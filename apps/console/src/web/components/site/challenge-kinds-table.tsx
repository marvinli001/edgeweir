import {
  CHALLENGE_PROVIDER_KINDS,
  PUZZLE_KINDS,
  PUZZLE_OUTCOMES,
  type StatsDimensions,
} from "@edgeweir/contract";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/layout/table";
import { formatNumber, formatPercent, m } from "@/lib/i18n";
import { outcomeKindLabel } from "@/lib/protection";

type ChallengeKindRow = StatsDimensions["challenges"]["byKind"][number];

const puzzleLabels = {
  solve_ms: m.challenges_solve_time,
  expired: m.challenges_expired,
  used: m.challenges_reused,
  unsupported: m.challenges_unsupported,
  overload: m.challenges_overload,
  error: m.challenges_error,
  alternative: m.challenges_switched,
};

function puzzleValue(row: ChallengeKindRow, key: (typeof PUZZLE_OUTCOMES)[number]) {
  if (!row.puzzle) return "—";
  if (key !== "solve_ms") return formatNumber(row.puzzle[key]);
  if (!row.passed || !row.puzzle.solve_ms) return "—";
  return m.origin_quality_ms({ value: formatNumber(Math.round(row.puzzle.solve_ms / row.passed)) });
}

const PROVIDER_OUTCOME_KINDS: ReadonlySet<string> = new Set([
  ...PUZZLE_KINDS,
  ...CHALLENGE_PROVIDER_KINDS.filter((kind) => kind !== "builtin"),
]);

export function ChallengeKindsTable({ rows }: { rows: readonly ChallengeKindRow[] }) {
  const columns = PUZZLE_OUTCOMES.filter((key) => rows.some((row) => row.puzzle?.[key]));
  const count = (value: number, shown: boolean) => (shown ? formatNumber(value) : "—");
  return (
    <div
      className="overflow-hidden rounded-md faint-well [--cell-bg:var(--well)]"
      data-testid="challenges-by-kind"
    >
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="cell-pinned">{m.challenges_kind()}</TableHead>
            <TableHead className="text-right">{m.challenges_issued()}</TableHead>
            <TableHead className="text-right">{m.challenges_passed()}</TableHead>
            <TableHead className="text-right">{m.challenges_failed()}</TableHead>
            <TableHead className="text-right">{m.challenges_rate()}</TableHead>
            <TableHead className="text-right">{m.challenges_escalated()}</TableHead>
            <TableHead className="text-right">{m.challenges_fallback()}</TableHead>
            {columns.map((key) => (
              <TableHead key={key} className="text-right">
                {puzzleLabels[key]()}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.kind} data-testid="challenges-kind-row" data-kind={row.kind}>
              <TableCell className="cell-pinned">{outcomeKindLabel(row.kind)}</TableCell>
              <TableCell className="text-right">{formatNumber(row.issued)}</TableCell>
              <TableCell className="text-right">{formatNumber(row.passed)}</TableCell>
              <TableCell className="text-right">{formatNumber(row.failed)}</TableCell>
              <TableCell className="text-right">
                {row.issued > 0
                  ? formatPercent(Math.min(100, (row.passed / row.issued) * 100))
                  : "—"}
              </TableCell>
              <TableCell className="text-right">
                {count(row.escalated, row.kind === "managed")}
              </TableCell>
              <TableCell className="text-right">
                {count(row.fallback, PROVIDER_OUTCOME_KINDS.has(row.kind))}
              </TableCell>
              {columns.map((key) => (
                <TableCell key={key} className="text-right">
                  {puzzleValue(row, key)}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
