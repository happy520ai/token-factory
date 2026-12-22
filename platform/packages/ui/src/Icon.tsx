const paths = {
  overview: "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
  usage: "M4 20V10h4v10 M10 20V4h4v16 M16 20v-7h4v7 M3 20h18",
  workboard: "M4 4h16v16H4z M4 9h16 M10 9v11 M13 13h4 M13 16h3",
  gateway: "M3 7h6v10H3z M15 3h6v6h-6z M15 15h6v6h-6z M9 12h3 M12 6v12 M12 6h3 M12 18h3",
  "model-pools": "M4 6h16 M4 12h16 M4 18h16 M8 4v4 M16 10v4 M10 16v4",
  mesh: "M9 9h6v6H9z M3 3h4v4H3z M17 3h4v4h-4z M3 17h4v4H3z M17 17h4v4h-4z M7 7l2 2 M15 9l2-2 M7 17l2-2 M15 15l2 2",
  accounts: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8 M17 4a4 4 0 0 1 0 8 M22 21v-2a4 4 0 0 0-3-3.87",
  engines: "M4 3h16v7H4z M4 14h16v7H4z M7 6.5h.01 M7 17.5h.01 M11 6.5h6 M11 17.5h6",
  benefits: "M3 8h18v4H3z M5 12v9h14v-9 M12 8v13 M12 8H7.5A2.5 2.5 0 1 1 10 5.5L12 8z M12 8h4.5A2.5 2.5 0 1 0 14 5.5L12 8z",
  tools: "M4 4h6v6H4z M14 4h6v6h-6z M4 14h6v6H4z M14 14h6v6h-6z",
  leakcheck: "M12 3l8 3v5c0 5-3.5 8-8 10-4.5-2-8-5-8-10V6l8-3z M9 11a3 3 0 1 0 6 0 3 3 0 0 0-6 0 M14 13l3 3",
  image: "M3 3h18v18H3z M3 17l6-6 5 5 3-3 4 4 M16 7h.01",
  arena: "M3 7h17 M16 3l4 4-4 4 M21 17H4 M8 13l-4 4 4 4",
  config: "M4 4v5 M4 15v5 M12 4v9 M12 19v1 M20 4v1 M20 11v9 M1 9h6v6H1z M9 13h6v6H9z M17 5h6v6h-6z",
  settings: "M9 3h6l1 3 3 1 2 5-2 5-3 1-1 3H9l-1-3-3-1-2-5 2-5 3-1 1-3z M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8",
  requests: "M3 12h4l3-8 4 16 3-8h4",
  success: "M9 12l2 2 4-4 M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18",
  clock: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18 M12 7v5l3 2",
  model: "M12 2l9 5v10l-9 5-9-5V7l9-5z M3 7l9 5 9-5 M12 12v10 M7.5 4.5l9 5",
  client: "M3 4h18v13H3z M8 21h8 M12 17v4 M7 8l-2 2 2 2 M17 8l2 2-2 2",
  refresh: "M20 7V3l-4 4h4 M20 7a8 8 0 1 0 0 10",
  ccode: "M4 17l6-6-6-6 M12 19h8",
  gush: "M12 3l8 5v8l-8 5-8-5V8l8-5z M8 12h8 M12 8v8",
  phanthy: "M12 3v18 M5 8h14 M7 8c0 6 4 9 10 10",
  "phanthy-cli": "M4 17l6-6-6-6 M12 19h8 M15 5h5",
  "phanthy-gui": "M3 5h18v14H3z M7 9h10 M7 13h6 M17 13h.01",
} as const;

export type IconName = keyof typeof paths;

export default function Icon({ name, className = "" }: { name: IconName; className?: string }) {
  return <svg className={`ui-icon ${className}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d={paths[name]} /></svg>;
}
