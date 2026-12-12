// LG1 by Lovegate: the mark and the small line icons the app draws. Icons are
// 20-unit strokes in currentColor so they follow the theme and the nav state.

export function Mark({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" className="mark">
      <rect width="32" height="32" rx="8" fill="var(--accent)" />
      <path d="M8 25V14a8 8 0 0 1 16 0v11" fill="none" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" />
      <path d="M8 25h16" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" />
      <path
        d="M16 21.2c-2.9-2-4.4-3.6-4.4-5.3 0-1.3 1-2.3 2.2-2.3.9 0 1.7.5 2.2 1.3.5-.8 1.3-1.3 2.2-1.3 1.2 0 2.2 1 2.2 2.3 0 1.7-1.5 3.3-4.4 5.3z"
        fill="var(--heart)"
        stroke="#fff"
        strokeWidth="0.6"
        transform="translate(16 18.2) scale(1.35) translate(-16 -17.4)"
      />
    </svg>
  );
}

export function Wordmark() {
  return (
    <span className="brand">
      <Mark />
      <span className="brand-words">
        <b>LG1</b>
        <small>by Lovegate</small>
      </span>
    </span>
  );
}

const paths: Record<string, string> = {
  home: "M3 10.5 10 4l7 6.5V17a1 1 0 0 1-1 1h-3.5v-5h-5v5H4a1 1 0 0 1-1-1z",
  agents: "M10 10a3 3 0 1 0 0-6 3 3 0 0 0 0 6zm-6 8c0-3.3 2.7-5.5 6-5.5s6 2.2 6 5.5",
  allowance: "M3 6.5h14v9H3zM3 9.5h14M6.5 13h3",
  approvals: "M4 10.5 8 14.5 16 6",
  activity: "M3 10h3l2-5 4 10 2-5h3",
  plan: "M4 4h12v12H4zM7.5 8h5M7.5 11h5M7.5 14h3",
  settings: "M10 12.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM10 2.5v2M10 15.5v2M2.5 10h2M15.5 10h2M4.7 4.7l1.4 1.4M13.9 13.9l1.4 1.4M4.7 15.3l1.4-1.4M13.9 6.1l1.4-1.4",
  wallet: "M3 6h13a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H3zM3 6l10-2.5V6M13.5 11h1.5",
  lock: "M5.5 9V7a4.5 4.5 0 0 1 9 0v2M4 9h12v8H4z",
  clock: "M10 17a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM10 6v4l2.5 2",
  hand: "M10 3v7M7 5v6M13 5v6M4.5 9.5V12a5.5 5.5 0 0 0 11 0V8",
  check: "M4 10.5 8 14.5 16 6",
  copy: "M7 7h9v9H7zM4 13V4h9",
  pause: "M7 4v12M13 4v12",
  plug: "M7 3v4M13 3v4M5 7h10v3a5 5 0 0 1-10 0zM10 15v3",
};

export function Icon({ name, size = 18 }: { name: keyof typeof paths | string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" aria-hidden="true" className="icon">
      <path d={paths[name] ?? ""} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
