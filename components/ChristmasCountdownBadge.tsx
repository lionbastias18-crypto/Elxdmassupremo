import React, { useEffect, useState } from 'react';
import { getChristmasCountdown } from '../services/christmasEvent';

interface ChristmasCountdownBadgeProps {
  mode: 'compact' | 'card' | 'full';
  lang: string;
}

export const ChristmasCountdownBadge: React.FC<ChristmasCountdownBadgeProps> = React.memo(({ mode, lang }) => {
  const [countdown, setCountdown] = useState(() => getChristmasCountdown(Date.now()));

  useEffect(() => {
    const tick = () => setCountdown(getChristmasCountdown(Date.now()));
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, []);

  if (mode === 'compact') {
    return (
      <span className="text-[10px] sm:text-xs font-mono text-amber-200 tabular-nums whitespace-nowrap">
        {countdown.formatted}
      </span>
    );
  }

  return (
    <div className="px-3 py-1.5 rounded-xl bg-black/50 border border-amber-300/40 text-amber-200 text-xs font-mono font-bold tabular-nums">
      {lang === 'es' ? `Termina en ${countdown.formatted}` : `Ends in ${countdown.formatted}`}
    </div>
  );
});
