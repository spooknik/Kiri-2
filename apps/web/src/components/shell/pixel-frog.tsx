/**
 * Retro 16×16 pixel-art frog mascot rendered as crisp inline SVG rects.
 *
 * A visual nod to Kiri v1's ASCII frog, keeping an identical 16×16 grid for
 * both normal and spicy modes so long-pressing the mascot never shifts the
 * header layout. Adjacent horizontal pixels of the same color are merged into
 * single `<rect>` runs at module load time.
 */

type Palette = Record<string, string>;

interface PixelRun {
  x: number;
  y: number;
  width: number;
  fill: string;
}

const NORMAL_PALETTE: Palette = {
  K: "#14532d", // deep forest outline
  G: "#22c55e", // frog green body
  H: "#4ade80", // mint highlight
  S: "#16a34a", // side/leg shading
  W: "#ffffff", // eye white & sparkle
  E: "#0f172a", // pupil
  P: "#f472b6", // rosy cheek blush
  C: "#dcfce7", // soft belly
};

const NORMAL_GRID: readonly string[] = [
  "................",
  "..KKKK....KKKK..",
  ".KHHHHK..KHHHHK.",
  ".KWWEWK..KWWEWK.",
  ".KWEEWK..KWEEWK.",
  ".KGGGGKKKKGGGGK.",
  "KGGGGGGGGGGGGGGK",
  "KGGPPGGGGGGPPGGK",
  "KGGGGKGGGGKGGGGK",
  "KGGGGGKKKKGGGGGK",
  ".KSGGGCCCCGGGSK.",
  ".KSGGCCCCCCGGSK.",
  "KSSGGCCCCCCGGSSK",
  "KSGKCCCCCCCCKGSK",
  ".KK.KKKKKKKK.KK.",
  "................",
];

const SPICY_PALETTE: Palette = {
  K: "#7f1d1d", // deep crimson outline
  G: "#ef4444", // fiery red body
  H: "#f87171", // warm coral highlight
  S: "#dc2626", // deeper red shading
  Y: "#facc15", // flame yellow / glowing eyes
  O: "#f97316", // flame orange / hot cheeks
  W: "#ffffff", // toothy grin glint
  E: "#1c1917", // pupil
  C: "#fecaca", // flushed belly
};

const SPICY_GRID: readonly string[] = [
  "..Y....OO....Y..",
  ".OKKKK.YY.KKKKO.",
  ".KHHHKKOOKKHHHK.",
  ".KYYEKKGGKKEYYK.",
  ".KYEEYKGGKYEEYK.",
  ".KGGGGKKKKGGGGK.",
  "KGGGGGGGGGGGGGGK",
  "KGGOOGGGGGGOOGGK",
  "KGGGGKKKKKKGGGGK",
  "KGGGGKWYYWKGGGGK",
  ".KSGGKCCCCKGGSK.",
  ".KSGGCCCCCCGGSK.",
  "KSSGGCCCCCCGGSSK",
  "KSGKCCCCCCCCKGSK",
  ".KK.KKKKKKKK.KK.",
  "................",
];

function compileRuns(grid: readonly string[], palette: Palette): readonly PixelRun[] {
  const runs: PixelRun[] = [];
  for (let y = 0; y < grid.length; y += 1) {
    const row = grid[y] ?? "";
    let x = 0;
    while (x < row.length) {
      const ch = row[x];
      const fill = ch ? palette[ch] : undefined;
      if (!fill) {
        x += 1;
        continue;
      }
      let end = x + 1;
      while (end < row.length && row[end] === ch) {
        end += 1;
      }
      runs.push({ x, y, width: end - x, fill });
      x = end;
    }
  }
  return runs;
}

const NORMAL_RUNS = compileRuns(NORMAL_GRID, NORMAL_PALETTE);
const SPICY_RUNS = compileRuns(SPICY_GRID, SPICY_PALETTE);

export interface PixelFrogProps {
  spicy?: boolean;
  className?: string;
}

export function PixelFrog({ spicy = false, className }: PixelFrogProps) {
  const runs = spicy ? SPICY_RUNS : NORMAL_RUNS;
  return (
    <svg
      viewBox="0 0 16 16"
      width={40}
      height={40}
      shapeRendering="crispEdges"
      aria-hidden="true"
      data-testid="pixel-frog"
      data-mode={spicy ? "spicy" : "normal"}
      className={className}
    >
      {runs.map((run) => (
        <rect
          key={`${run.y}-${run.x}`}
          x={run.x}
          y={run.y}
          width={run.width}
          height={1}
          fill={run.fill}
        />
      ))}
    </svg>
  );
}
