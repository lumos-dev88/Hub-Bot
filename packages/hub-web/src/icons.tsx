import type React from "react";

const Icon = ({
  size = 16,
  stroke = 1.5,
  fill,
  children,
  ...rest
}: {
  size?: number;
  stroke?: number;
  fill?: string;
  children: React.ReactNode;
  [k: string]: unknown;
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill={fill || "none"}
    stroke="currentColor"
    strokeWidth={stroke}
    strokeLinecap="round"
    strokeLinejoin="round"
    {...rest}
  >
    {children}
  </svg>
);

export const IconCheck = (p: Record<string, unknown>) => (
  <Icon {...p}>
    <path d="M20 6 9 17l-5-5" />
  </Icon>
);

interface AvatarAI {
  seed: number;
  shape: string;
  name?: string;
}

export function Avatar({
  ai,
  size = 40,
  ring = false,
  pulse = false,
}: {
  ai: AvatarAI;
  size?: number;
  ring?: boolean;
  pulse?: boolean;
}) {
  const h = ai.seed;
  const h2 = (h + 40) % 360;
  const bg = `linear-gradient(135deg, hsl(${h} 70% 58%) 0%, hsl(${h2} 65% 42%) 100%)`;

  const shapes: Record<string, React.ReactNode> = {
    flower: (
      <g>
        {[0, 60, 120, 180, 240, 300].map((a) => (
          <ellipse
            key={a}
            cx="20"
            cy="11"
            rx="4"
            ry="6"
            fill="white"
            fillOpacity="0.75"
            transform={`rotate(${a} 20 20)`}
          />
        ))}
        <circle cx="20" cy="20" r="3.5" fill="white" fillOpacity="0.95" />
      </g>
    ),
    orbit: (
      <g stroke="white" fill="none" strokeLinecap="round">
        <circle cx="20" cy="20" r="3" strokeOpacity="0.95" strokeWidth="2" />
        <circle cx="20" cy="20" r="7" strokeOpacity="0.55" strokeWidth="1.5" />
        <circle cx="20" cy="20" r="11" strokeOpacity="0.3" strokeWidth="1" />
      </g>
    ),
    diamond: (
      <g>
        <path
          d="M20 8 L30 20 L20 32 L10 20 Z"
          fill="white"
          fillOpacity="0.2"
          stroke="white"
          strokeOpacity="0.9"
          strokeWidth="1.5"
          strokeLinejoin="round"
        />
        <path d="M20 8 L20 32 M10 20 L30 20" stroke="white" strokeOpacity="0.5" strokeWidth="1" />
        <circle cx="20" cy="20" r="2.5" fill="white" fillOpacity="0.95" />
      </g>
    ),
    cloud: (
      <g>
        <circle cx="14" cy="22" r="5" fill="white" fillOpacity="0.55" />
        <circle cx="24" cy="18" r="6" fill="white" fillOpacity="0.7" />
        <circle cx="18" cy="14" r="3" fill="white" fillOpacity="0.85" />
        <circle cx="27" cy="26" r="2.5" fill="white" fillOpacity="0.6" />
        <circle cx="12" cy="15" r="1.5" fill="white" fillOpacity="0.9" />
      </g>
    ),
    sun: (
      <g>
        <circle cx="20" cy="20" r="6" fill="white" fillOpacity="0.9" />
        {[0, 45, 90, 135, 180, 225, 270, 315].map((a) => (
          <rect
            key={a}
            x="19"
            y="6"
            width="2"
            height="4"
            rx="1"
            fill="white"
            fillOpacity="0.75"
            transform={`rotate(${a} 20 20)`}
          />
        ))}
      </g>
    ),
    default: (
      <g>
        <circle cx="20" cy="20" r="8" fill="white" fillOpacity="0.3" />
        <circle cx="20" cy="20" r="4" fill="white" fillOpacity="0.8" />
      </g>
    ),
  };

  return (
    <div
      style={{
        width: size,
        height: size,
        borderRadius: Math.round(size * 0.3),
        background: bg,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        position: "relative",
        flexShrink: 0,
        boxShadow: ring
          ? `0 0 0 2px var(--bg-0), 0 0 0 3.5px hsl(${h} 70% 60%), 0 6px 20px -4px hsla(${h},70%,50%,0.5)`
          : `0 0 0 1px rgba(255,255,255,0.08) inset, 0 3px 10px -2px hsla(${h},70%,40%,0.35)`,
        overflow: "hidden",
      }}
    >
      <svg width={size * 0.95} height={size * 0.95} viewBox="0 0 40 40">
        {shapes[ai.shape] || shapes.default}
      </svg>
      {pulse && (
        <span
          style={{
            position: "absolute",
            inset: -2,
            borderRadius: Math.round(size * 0.3) + 2,
            boxShadow: `0 0 0 2px hsla(${h},70%,60%,0.5)`,
            animation: "avatarPulse 2.4s ease-in-out infinite",
            pointerEvents: "none",
          }}
        />
      )}
    </div>
  );
}
