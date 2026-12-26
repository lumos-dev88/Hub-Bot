package server

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
)

const maxJSONBodyBytes = 2 * 1024 * 1024

type apiErrorBody struct {
	Code    domain.ErrorCode `json:"code"`
	Message string           `json:"message"`
	Details map[string]any   `json:"details,omitempty"`
}

type apiEnvelope struct {
	OK        bool          `json:"ok"`
	Data      any           `json:"data,omitempty"`
	Error     *apiErrorBody `json:"error,omitempty"`
	RequestID string        `json:"requestId"`
}

func writeOK(w http.ResponseWriter, r *http.Request, status int, data any) {
	reqID := RequestIDFromContext(r.Context())
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Request-Id", reqID)
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(apiEnvelope{
		OK:        true,
		Data:      data,
		RequestID: reqID,
	})
}

func writeError(w http.ResponseWriter, r *http.Request, err error) {
	reqID := RequestIDFromContext(r.Context())
	status := http.StatusInternalServerError
	body := &apiErrorBody{
		Code:    domain.ErrInternal,
		Message: "internal server error",
	}

	var appErr *domain.AppError
	if errors.As(err, &appErr) {
		if appErr.Status > 0 {
			status = appErr.Status
		}
		body = &apiErrorBody{
			Code:    appErr.Code,
			Message: appErr.Message,
			Details: appErr.Details,
		}
	}

	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Request-Id", reqID)
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(apiEnvelope{
		OK:        false,
		Error:     body,
		RequestID: reqID,
	})
}

func decodeJSONBody(w http.ResponseWriter, r *http.Request, dst any) error {
	r.Body = http.MaxBytesReader(w, r.Body, maxJSONBodyBytes)
	dec := json.NewDecoder(r.Body)
	if err := dec.Decode(dst); err != nil {
		if errors.Is(err, io.EOF) {
			return domain.ValidationError("request body is empty", nil)
		}
		return domain.ValidationError("invalid JSON request body", map[string]any{"reason": err.Error()})
	}
	return nil
}
