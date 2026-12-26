package doctor

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	goruntime "runtime"
	"strings"
	"time"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/acp"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/uplink"
)

var (
	reAuthBearer    = regexp.MustCompile(`(?i)(authorization["']?\s*[:=]\s*["']?bearer\s+)[^\s"',;]+`)
	reBearerToken   = regexp.MustCompile(`(?i)\b(bearer\s+)[A-Za-z0-9._\-]{6,}`)
	reKeyValueToken = regexp.MustCompile(`(?i)(\b(?:nodeToken|apiToken|localMcpSecret|token|secret|password|appSecret|clientSecret)["']?\s*[:=]\s*["']?)[^\s"',;}]+`)
	reHnToken       = regexp.MustCompile(`\bhn_[A-Za-z0-9._\-]{4,}\b`)
	reDtkToken      = regexp.MustCompile(`\bdtk_[A-Za-z0-9._\-]{4,}\b`)
	reURLCreds      = regexp.MustCompile(`(https?|wss?)://[^/\s@]+:[^/\s@]+@`)
)

// SanitizeText strips all known credential patterns (hn_*, dtk_*, Bearer tokens, apiToken/secret
// key-values, URL userinfo) as well as any explicit extraSecrets before returning diagnostic output.
func SanitizeText(raw string, extraSecrets ...string) string {
	out := strings.TrimSpace(raw)
	if out == "" {
		return ""
	}
	for _, secret := range extraSecrets {
		trimmed := strings.TrimSpace(secret)
		if len(trimmed) >= 6 {
			out = strings.ReplaceAll(out, trimmed, "[REDACTED]")
		}
	}
	out = reURLCreds.ReplaceAllString(out, "${1}://[REDACTED]@")
	out = reAuthBearer.ReplaceAllString(out, "${1}[REDACTED]")
	out = reBearerToken.ReplaceAllString(out, "${1}[REDACTED]")
	out = reKeyValueToken.ReplaceAllString(out, "${1}[REDACTED]")
	out = reHnToken.ReplaceAllString(out, "[REDACTED]")
	out = reDtkToken.ReplaceAllString(out, "[REDACTED]")
	return out
}

// Input holds the read-only snapshot inspected by Run.
type Input struct {
	NodeID             string
	Name               string
	Version            string
	OS                 string
	Arch               string
	ListenAddr         string
	LocalMCPSecretSet  bool
	OfflineCLI         bool
	Uplink             domain.HubUplinkView
	GitEngine          domain.GitEngineInfo
	DetectedFrameworks []domain.DetectedFramework
	Bots               []domain.NodeBotView
	KnownSecrets       []string
}

// Run executes the 4 deterministic read-only connectivity and safety checks for hub-node
// and guarantees every returned string is sanitized against credential leakage.
func Run(in Input) domain.NodeDoctorReport {
	osName := in.OS
	if osName == "" {
		osName = goruntime.GOOS
	}
	archName := in.Arch
	if archName == "" {
		archName = goruntime.GOARCH
	}

	checks := []domain.DoctorCheckItem{
		checkUplink(in.Uplink, in.OfflineCLI),
		checkMCPTunnel(in.ListenAddr, in.LocalMCPSecretSet, in.Uplink, in.OfflineCLI),
		checkGitEngine(osName, in.GitEngine, in.Bots),
		checkACPFrameworks(in.DetectedFrameworks, in.Bots),
	}

	summary := domain.DoctorSummary{Status: domain.DoctorStatusOK}
	for i := range checks {
		checks[i].Summary = SanitizeText(checks[i].Summary, in.KnownSecrets...)
		checks[i].Detail = SanitizeText(checks[i].Detail, in.KnownSecrets...)
		checks[i].Suggestion = SanitizeText(checks[i].Suggestion, in.KnownSecrets...)

		switch checks[i].Status {
		case domain.DoctorStatusOK:
			summary.OK++
		case domain.DoctorStatusWarn:
			summary.Warn++
			if summary.Status == domain.DoctorStatusOK {
				summary.Status = domain.DoctorStatusWarn
			}
		case domain.DoctorStatusError:
			summary.Error++
			summary.Status = domain.DoctorStatusError
		}
		if checks[i].Fixable {
			summary.Fixable++
		}
	}

	return domain.NodeDoctorReport{
		GeneratedAt: time.Now().UTC().Format(time.RFC3339Nano),
		NodeID:      in.NodeID,
		Name:        SanitizeText(in.Name, in.KnownSecrets...),
		Version:     in.Version,
		OS:          osName,
		Arch:        archName,
		Summary:     summary,
		Checks:      checks,
	}
}

func checkUplink(u domain.HubUplinkView, offlineCLI bool) domain.DoctorCheckItem {
	item := domain.DoctorCheckItem{
		ID:    "uplink",
		Label: "中心上行 WS",
	}

	if !u.Enabled || strings.TrimSpace(u.HubURL) == "" {
		item.Status = domain.DoctorStatusWarn
		item.Summary = "中心上行未启用（当前为本地自治模式）"
		item.Detail = fmt.Sprintf("status=%s, hasNodeToken=%v", u.Status, u.HasNodeToken)
		item.Suggestion = "如需接入中心 Hub，请在节点设置中填写 hubUrl 与配对令牌 hn_*** 并启用上行"
		return item
	}

	if _, err := uplink.NormalizeUplinkURL(u.HubURL); err != nil {
		item.Status = domain.DoctorStatusError
		item.Summary = "中心上行 hubUrl 格式无效"
		item.Detail = err.Error()
		item.Suggestion = "请确认 hubUrl 为合法的 ws://、wss://、http:// 或 https:// 地址"
		return item
	}

	details := []string{
		fmt.Sprintf("url=%s", SanitizeText(u.HubURL)),
		fmt.Sprintf("status=%s", u.Status),
		fmt.Sprintf("hasToken=%v", u.HasNodeToken),
		fmt.Sprintf("droppedFrames=%d", u.DroppedFrames),
	}
	if u.LastConnectedAt != "" {
		details = append(details, "lastConnectedAt="+u.LastConnectedAt)
	}
	if u.LastPongAt != "" {
		details = append(details, "lastPongAt="+u.LastPongAt)
	}
	if u.LastError != "" {
		details = append(details, "lastError="+u.LastError)
	}
	item.Detail = strings.Join(details, ", ")

	if offlineCLI {
		if !u.HasNodeToken {
			item.Status = domain.DoctorStatusWarn
			item.Summary = "离线 CLI 自检：hubUrl 格式合法，但尚未配置节点配对令牌"
			item.Suggestion = "请在中心 Hub 签发 hn_*** 配对令牌并写入 node.yaml"
			return item
		}
		item.Status = domain.DoctorStatusWarn
		item.Summary = "离线 CLI 自检：中心上行配置合法，未检测运行态实时连接"
		item.Suggestion = "启动 hub-node 后可通过 GET /api/node/diagnostics 查看实时 WS 连接与心跳"
		return item
	}

	switch u.Status {
	case domain.UplinkStatusConnected:
		if u.DroppedFrames > 0 {
			item.Status = domain.DoctorStatusWarn
			item.Summary = fmt.Sprintf("中心上行已连接，但累计存在 %d 帧满队列丢弃", u.DroppedFrames)
			item.Suggestion = "检查中心网络延迟或并发输出负载"
		} else {
			item.Status = domain.DoctorStatusOK
			if u.LastPongAt != "" {
				item.Summary = "中心上行 WS 已连接且心跳正常"
			} else {
				item.Summary = "中心上行 WS 已连接"
			}
		}
	case domain.UplinkStatusConnecting, domain.UplinkStatusReconnecting:
		item.Status = domain.DoctorStatusWarn
		item.Summary = fmt.Sprintf("中心上行正在重连（status=%s）", u.Status)
		item.Suggestion = "检查中心 Hub 在线状态、局域网连通性与配对令牌是否有效"
	default:
		item.Status = domain.DoctorStatusError
		item.Summary = fmt.Sprintf("中心上行异常（status=%s）", u.Status)
		item.Suggestion = "检查中心 Hub 地址与配对令牌后点击重新连接"
	}
	return item
}

func checkMCPTunnel(listenAddr string, secretSet bool, u domain.HubUplinkView, offlineCLI bool) domain.DoctorCheckItem {
	item := domain.DoctorCheckItem{
		ID:    "mcp_tunnel",
		Label: "本地 MCP 隧道",
	}

	addr := strings.TrimSpace(listenAddr)
	if offlineCLI || (addr == "" && !secretSet) {
		item.Status = domain.DoctorStatusWarn
		item.Summary = "离线 CLI 自检模式：守护进程未运行，本地环回 MCP 端点未启动"
		item.Suggestion = "启动 hub-node 守护进程后通过 GET /api/node/diagnostics 查看运行态 MCP 隧道"
		return item
	}
	if addr == "" || !secretSet {
		item.Status = domain.DoctorStatusError
		item.Summary = "本地 MCP 环回端点或进程内密钥未就绪"
		item.Detail = fmt.Sprintf("listenAddr=%q, localMcpSecretReady=%v", addr, secretSet)
		item.Suggestion = "重启 hub-node 守护进程并检查本地监听端口"
		return item
	}

	item.Detail = fmt.Sprintf("listenAddr=%s, localMcpSecretReady=true, uplinkStatus=%s", addr, u.Status)
	if u.Status == domain.UplinkStatusConnected {
		item.Status = domain.DoctorStatusOK
		item.Summary = "本地 MCP 环回代理与中心上行隧道均已就绪"
		return item
	}

	item.Status = domain.DoctorStatusWarn
	item.Summary = "本地 MCP 环回端点已就绪，但中心上行未连接（工具调用将返回 503）"
	item.Suggestion = "恢复中心上行 WS 连接后，远程 MCP 工具即可自动恢复可用"
	return item
}

func checkGitEngine(osName string, engine domain.GitEngineInfo, bots []domain.NodeBotView) domain.DoctorCheckItem {
	item := domain.DoctorCheckItem{
		ID:    "git_engine",
		Label: "Git 引擎与安全配置",
	}

	var (
		gitRepoCount    int
		tokenLeakRepos  []string
		missingAutocrlf []string
		missingLongpath []string
	)
	seenDirs := make(map[string]struct{})
	for _, b := range bots {
		wd := strings.TrimSpace(b.Bot.WorkingDir)
		if wd == "" || domain.IsUNCNetworkPath(wd) {
			continue
		}
		if _, dup := seenDirs[wd]; dup {
			continue
		}
		seenDirs[wd] = struct{}{}

		cfgPath := filepath.Join(wd, ".git", "config")
		raw, err := os.ReadFile(cfgPath)
		if err != nil {
			continue
		}
		gitRepoCount++
		content := string(raw)
		if reHnToken.MatchString(content) {
			tokenLeakRepos = append(tokenLeakRepos, b.Bot.Name)
		}
		lower := strings.ToLower(content)
		if !containsGitOption(lower, "autocrlf", "false") {
			missingAutocrlf = append(missingAutocrlf, b.Bot.Name)
		}
		if osName == "windows" && !containsGitOption(lower, "longpaths", "true") {
			missingLongpath = append(missingLongpath, b.Bot.Name)
		}
	}

	detailParts := []string{
		fmt.Sprintf("mode=%s", engine.Mode),
		fmt.Sprintf("systemAvailable=%v", engine.SystemAvailable),
		fmt.Sprintf("version=%s", engine.Version),
		fmt.Sprintf("checkedGitRepos=%d", gitRepoCount),
	}

	if len(tokenLeakRepos) > 0 {
		item.Status = domain.DoctorStatusError
		item.Summary = fmt.Sprintf("检测到 %d 个 Bot 仓库的 .git/config 存在明文 hn_* 令牌残留", len(tokenLeakRepos))
		detailParts = append(detailParts, "leakedBots="+strings.Join(tokenLeakRepos, ","))
		item.Detail = strings.Join(detailParts, ", ")
		item.Suggestion = "立即清理对应仓库 .git/config 中的明文令牌并在中心吊销重签节点配对令牌"
		return item
	}

	var warnings []string
	if len(missingAutocrlf) > 0 {
		warnings = append(warnings, fmt.Sprintf("%d 个仓库未设置仓级 core.autocrlf=false (%s)", len(missingAutocrlf), strings.Join(missingAutocrlf, ",")))
	}
	if len(missingLongpath) > 0 {
		warnings = append(warnings, fmt.Sprintf("%d 个 Windows 仓库未设置仓级 core.longpaths=true (%s)", len(missingLongpath), strings.Join(missingLongpath, ",")))
	}
	if len(warnings) > 0 {
		item.Status = domain.DoctorStatusWarn
		item.Summary = "Git 引擎可用，但部分仓库缺少推荐仓级配置"
		detailParts = append(detailParts, strings.Join(warnings, "; "))
		item.Detail = strings.Join(detailParts, ", ")
		item.Suggestion = "执行一次 git_sync 自动写入仓级配置，或手动运行 git config --local core.autocrlf false"
		return item
	}

	item.Status = domain.DoctorStatusOK
	if engine.Mode == "system" {
		item.Summary = fmt.Sprintf("系统 Git 引擎就绪（%s），已核查 %d 个仓库无明文令牌残留", engine.Version, gitRepoCount)
	} else {
		item.Summary = fmt.Sprintf("内置纯 Go Git 引擎就绪（%s），已核查 %d 个仓库无明文令牌残留", engine.Version, gitRepoCount)
	}
	item.Detail = strings.Join(detailParts, ", ")
	return item
}

func containsGitOption(lowerConfig, key, value string) bool {
	for _, line := range strings.Split(lowerConfig, "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "#") || strings.HasPrefix(trimmed, ";") {
			continue
		}
		eq := strings.IndexByte(trimmed, '=')
		if eq <= 0 {
			continue
		}
		k := strings.TrimSpace(trimmed[:eq])
		v := strings.TrimSpace(trimmed[eq+1:])
		if k == key && v == value {
			return true
		}
	}
	return false
}

func checkACPFrameworks(detected []domain.DetectedFramework, bots []domain.NodeBotView) domain.DoctorCheckItem {
	item := domain.DoctorCheckItem{
		ID:    "acp_frameworks",
		Label: "ACP CLI 与工作目录",
	}

	var availableCLIs []string
	seenCLI := make(map[string]struct{})
	for _, f := range detected {
		if f.ID == domain.FrameworkCustom {
			continue
		}
		if f.Available {
			label := string(f.ID)
			if _, ok := seenCLI[label]; !ok {
				seenCLI[label] = struct{}{}
				availableCLIs = append(availableCLIs, label)
			}
		}
	}
	// Also probe optional extra CLIs (claude/codex) for diagnostic visibility without altering preset list.
	for _, extra := range []string{"claude", "codex"} {
		if _, err := acp.VerifyExecutable(extra); err == nil {
			if _, ok := seenCLI[extra]; !ok {
				seenCLI[extra] = struct{}{}
				availableCLIs = append(availableCLIs, extra)
			}
		}
	}

	var (
		uncBots     []string
		missingDirs []string
		hasCustom   bool
	)
	for _, b := range bots {
		if b.Bot.Framework == domain.FrameworkCustom && strings.TrimSpace(b.Bot.Command) != "" {
			hasCustom = true
		}
		wd := strings.TrimSpace(b.Bot.WorkingDir)
		if domain.IsUNCNetworkPath(wd) {
			uncBots = append(uncBots, b.Bot.Name)
			continue
		}
		info, err := os.Stat(wd)
		if err != nil || !info.IsDir() {
			missingDirs = append(missingDirs, b.Bot.Name)
		}
	}

	detailParts := []string{
		fmt.Sprintf("availableCLIs=[%s]", strings.Join(availableCLIs, ",")),
		fmt.Sprintf("bots=%d", len(bots)),
	}

	if len(uncBots) > 0 || len(missingDirs) > 0 {
		item.Status = domain.DoctorStatusError
		var errs []string
		if len(uncBots) > 0 {
			errs = append(errs, fmt.Sprintf("检测到禁用 UNC 工作目录(%s)", strings.Join(uncBots, ",")))
		}
		if len(missingDirs) > 0 {
			errs = append(errs, fmt.Sprintf("工作目录不存在(%s)", strings.Join(missingDirs, ",")))
		}
		item.Summary = strings.Join(errs, "；")
		item.Detail = strings.Join(detailParts, ", ")
		item.Suggestion = "请为对应 Bot 配置存在的本地工作目录（严禁使用 SMB/UNC 网络路径）"
		return item
	}

	if len(availableCLIs) == 0 && !hasCustom {
		item.Status = domain.DoctorStatusWarn
		item.Summary = "未在 PATH 中探测到 agy/opencode/claude/codex CLI"
		item.Detail = strings.Join(detailParts, ", ")
		item.Suggestion = "安装 agy 或 opencode 并加入 PATH，或在创建 Bot 时选用 custom 框架指定可执行路径"
		return item
	}

	item.Status = domain.DoctorStatusOK
	item.Summary = fmt.Sprintf("已探测到 %d 个可用 CLI，%d 个 Bot 工作目录均合法存在", len(availableCLIs), len(bots))
	item.Detail = strings.Join(detailParts, ", ")
	return item
}

// FormatHumanReport renders a concise human-readable terminal diagnostic summary.
func FormatHumanReport(report domain.NodeDoctorReport) string {
	var b strings.Builder
	b.WriteString(fmt.Sprintf("hub-node doctor (%s · %s/%s · node=%s)\n", report.Version, report.OS, report.Arch, report.NodeID))
	b.WriteString(fmt.Sprintf("Summary: status=%s (ok=%d warn=%d error=%d)\n", report.Summary.Status, report.Summary.OK, report.Summary.Warn, report.Summary.Error))
	for _, c := range report.Checks {
		tag := strings.ToUpper(string(c.Status))
		b.WriteString(fmt.Sprintf("  [%s] %s (%s): %s\n", tag, c.Label, c.ID, c.Summary))
		if c.Detail != "" {
			b.WriteString(fmt.Sprintf("       detail: %s\n", c.Detail))
		}
		if c.Suggestion != "" {
			b.WriteString(fmt.Sprintf("       hint:   %s\n", c.Suggestion))
		}
	}
	return b.String()
}
