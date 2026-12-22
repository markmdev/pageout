type StripProps = { total: number; sequence: string; count: number; good: boolean; id?: string };

const HEIGHT = 16;
const BAR = 0.56;

export function Strip({ total, sequence, count, good, id }: StripProps) {
  if (total === 0 && count === 0) return null;
  const slots = Math.max(total, count);
  let failed = "";
  let passed = "";
  for (let i = 0; i < count; i++) {
    if (sequence[i] === "1") failed += `M${i} 0h${BAR}v${HEIGHT}h-${BAR}z`;
    else passed += `M${i} ${HEIGHT * 0.55}h${BAR}v${HEIGHT * 0.45}h-${BAR}z`;
  }
  return (
    <svg id={id} className="strip" viewBox={`0 0 ${slots} ${HEIGHT}`} preserveAspectRatio="none" role="img" aria-label={`${count} of ${total} probe requests, ${[...sequence].filter((c) => c === "1").length} failed`}>
      {count < slots && <rect className="rest" x={count} y={HEIGHT - 1.5} width={slots - count} height="1.5" />}
      <path className="bad" d={failed} />
      <path className={good ? "good" : "flat"} d={passed} />
    </svg>
  );
}
