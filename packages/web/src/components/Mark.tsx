// WHY: the same keycap is drawn in public/favicon.svg; change both together.
export function Mark({ size = 24 }: { size?: number }) {
  return (
    <svg className="mark" viewBox="0 0 32 32" width={size} height={size} aria-hidden="true">
      <rect className="base" x="2" y="6" width="28" height="25" rx="7" />
      <g className="cap">
        <rect className="face" x="2" y="1" width="28" height="26" rx="7" />
        <path className="shine" d="M9 3.6h14" />
        <path className="hash" d="M13.4 8.2l-1.8 11.6M20.4 8.2l-1.8 11.6M9.4 11.6h14M8.6 16.4h14" />
      </g>
    </svg>
  );
}
