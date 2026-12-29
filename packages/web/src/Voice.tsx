import { motion, useReducedMotion } from "motion/react";
import { cn } from "./components/ui/utils";
export function Voice({ className, active = true }: { className?: string; active?: boolean }) {
  const reduce = useReducedMotion();
  return (
    <div aria-hidden className={cn("flex items-center justify-between gap-[2px]", className)}>
      {Array.from({ length: 69 }, (_, i) => {
        const f = Math.sin(i * 0.237) ** 4 * 0.37 + Math.sin(i * 0.47) ** 2 * 0.52;
        const height = 5 + 100 * (0.14 + f) * Math.sin((Math.PI * i) / 68) ** 1.15 * (0.48 + 0.52 * Math.cos(23 * i) ** 2);
        return (
          <motion.span
            key={i}
            style={{ height: height + "%", opacity: 0.45 + 0.55 * Math.sin((Math.PI * i) / 68) }}
            className="min-h-0.5 flex-1 rounded-full bg-current"
            animate={{ scaleY: active && !reduce ? [0.68, 1, 0.45, 0.82, 0.68] : 1 }}
            transition={{
              duration: 0.83 + Math.sin(i * 0.85) * 0.35,
              delay: -i * 0.12,
              repeat: active && !reduce ? Infinity : 0,
              ease: "easeInOut",
            }}
          />
        );
      })}
    </div>
  );
}
