import type { AnalyticsRange } from "@edgeweir/contract";
import { chartData } from "@/components/analytics/breakdown-charts";
import { LineChart } from "@/components/arc/line-chart/line-chart";
import { cn } from "@/lib/utils";

type MetricDatum = {
  time: string;
  value: number | null;
};

/**
 * One series as a brand line over a faint wash (Arc's line chart). Value ticks run down the right and time ticks
 * follow the range. Buckets without a value leave gaps.
 */
export function MetricChart({
  data,
  label,
  format,
  range,
  onRead,
  domain,
  onClick,
  className,
  height = 128,
}: {
  data: MetricDatum[];
  label: string;
  format: (value: number) => string;
  range: AnalyticsRange;
  onRead?: (index: number | null) => void;
  domain?: [number, number];
  onClick?: () => void;
  className?: string;
  height?: number;
}) {
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the card's own button opens the same details; this only widens the pointer target
    // biome-ignore lint/a11y/useKeyWithClickEvents: as above
    <div className={cn("flex h-full w-full flex-col justify-end", className)} onClick={onClick}>
      <LineChart
        data={chartData(data, ["value"], range)}
        series={[{ key: "value", label, color: "var(--arc-series-1)", area: true }]}
        label={label}
        height={height}
        legend={false}
        onActiveChange={onRead}
        curve="linear"
        domain={domain}
        formatValue={(value) => format(value)}
        formatTick={format}
      />
    </div>
  );
}
