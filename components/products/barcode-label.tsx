import { encodeBarcode, quietZone, type BarcodeSymbol } from "@/lib/barcode";
import { labelPrices, slotPosition, type LabelOptions, type LabelProduct, type LabelSize } from "@/lib/products/labels";

// Works on the server (print page) and in the browser (preview): no hooks, sizes in mm.

const MONO = "ui-monospace, Menlo, Consolas, 'Liberation Mono', 'Courier New', monospace";
const SANS = "Arial, Helvetica, 'Liberation Sans', sans-serif";

/** Module ranges of the taller guard bars. */
function guards(symbol: BarcodeSymbol): Array<[number, number]> {
  if (symbol.kind === "ean13") return [[0, 3], [45, 50], [92, 95]];
  if (symbol.kind === "ean8") return [[0, 3], [31, 36], [64, 67]];
  return [];
}

/** Barcode bars with the digits underneath, sized in mm. Bars shrink (never grow) to fit `maxWidth`. */
export function BarcodeSvg({
  symbol,
  module,
  barHeight,
  maxWidth,
  digits,
  guardDrop,
}: {
  symbol: BarcodeSymbol;
  /** Widest module, in mm. */
  module: number;
  barHeight: number;
  maxWidth: number;
  /** Digit size and baseline (measured from the top of the bars), in mm. Default: follows the module width. */
  digits?: { size: number; baseline: number };
  /** How far EAN guard bars reach below the others, in mm. */
  guardDrop?: number;
}) {
  const q = quietZone(symbol.kind);
  const total = q.left + symbol.modules.length + q.right;
  const m = Math.min(module, maxWidth / total);
  const isEan = symbol.kind !== "code128";
  const font = digits?.size ?? Math.max(1.5, Math.min(m * 8, 3.2));
  const textY = digits?.baseline ?? barHeight + font * 0.92;
  const guardExtra = isEan ? (guardDrop ?? font * 0.55) : 0;
  const width = total * m;
  const height = textY + font * 0.13;
  const guardRanges = guards(symbol);
  const inGuard = (i: number) => guardRanges.some(([a, b]) => i >= a && i < b);

  // One rectangle per run of bars (guard bars are kept separate: they are taller).
  const bars: Array<{ x: number; w: number; tall: boolean }> = [];
  const mods = symbol.modules;
  let i = 0;
  while (i < mods.length) {
    if (mods[i] !== "1") {
      i++;
      continue;
    }
    const tall = inGuard(i);
    let j = i;
    while (j < mods.length && mods[j] === "1" && inGuard(j) === tall) j++;
    bars.push({ x: (q.left + i) * m, w: (j - i) * m, tall });
    i = j;
  }

  const digit = (ch: string, centre: number, key: string | number) => (
    <text key={key} x={centre} y={textY} textAnchor="middle" fontSize={font} fontFamily={MONO}>
      {ch}
    </text>
  );
  const text: React.ReactNode[] = [];
  const t = symbol.text;
  if (symbol.kind === "ean13") {
    text.push(
      <text key="first" x={(q.left - 1.2) * m} y={textY} textAnchor="end" fontSize={font} fontFamily={MONO}>
        {t[0]}
      </text>,
    );
    for (let k = 0; k < 6; k++) text.push(digit(t[1 + k], (q.left + 3 + 7 * k + 3.5) * m, `l${k}`));
    for (let k = 0; k < 6; k++) text.push(digit(t[7 + k], (q.left + 50 + 7 * k + 3.5) * m, `r${k}`));
  } else if (symbol.kind === "ean8") {
    for (let k = 0; k < 4; k++) text.push(digit(t[k], (q.left + 3 + 7 * k + 3.5) * m, `l${k}`));
    for (let k = 0; k < 4; k++) text.push(digit(t[4 + k], (q.left + 36 + 7 * k + 3.5) * m, `r${k}`));
  } else {
    text.push(
      <text key="t" x={width / 2} y={textY} textAnchor="middle" fontSize={font} fontFamily={MONO}>
        {t}
      </text>,
    );
  }

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={`0 0 ${width} ${height}`}
      width={`${width}mm`}
      height={`${height}mm`}
      role="img"
      aria-label={`Barcode ${t}`}
      style={{ display: "block", flexShrink: 0 }}
    >
      <g fill="#000" shapeRendering="crispEdges">
        {bars.map((b, k) => (
          <rect key={k} x={b.x} y={0} width={b.w} height={barHeight + (b.tall ? guardExtra : 0)} />
        ))}
      </g>
      <g fill="#000">{text}</g>
    </svg>
  );
}

/** One label: shop name, product name, barcode and prices, laid out for the label size. */
export function BarcodeLabel({
  product,
  size,
  options,
  shopName,
  chargesGst,
  symbol,
}: {
  product: LabelProduct;
  size: LabelSize;
  options: LabelOptions;
  shopName: string;
  chargesGst: boolean;
  /** Pass when already encoded (the print page prints the same product many times). */
  symbol?: BarcodeSymbol | null;
}) {
  const code = symbol === undefined ? encodeBarcode(product.barcode) : symbol;
  if (size.strip) {
    return <StripLabel product={product} size={size} strip={size.strip} options={options} shopName={shopName} chargesGst={chargesGst} code={code} />;
  }
  const k = size.text;
  const padX = 1.4;
  const prices = labelPrices(product, options, chargesGst);
  const hasPrice = prices.mrp !== null || prices.price !== null;
  return (
    <div
      style={{
        boxSizing: "border-box",
        width: `${size.width}mm`,
        height: `${size.height}mm`,
        padding: `${0.9 * k}mm ${padX}mm`,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: `${0.35 * k}mm`,
        overflow: "hidden",
        background: "#fff",
        color: "#000",
        fontFamily: SANS,
        textAlign: "center",
      }}
    >
      {options.shop && shopName ? (
        <div
          style={{
            maxWidth: "100%",
            fontSize: `${1.75 * k}mm`,
            lineHeight: 1.15,
            fontWeight: 700,
            letterSpacing: "0.05em",
            textTransform: "uppercase",
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          {shopName}
        </div>
      ) : null}
      <div
        style={{
          maxWidth: "100%",
          fontSize: `${2.45 * k}mm`,
          lineHeight: 1.12,
          fontWeight: 700,
          overflowWrap: "anywhere",
          display: "-webkit-box",
          WebkitLineClamp: size.nameLines,
          WebkitBoxOrient: "vertical",
          overflow: "hidden",
        }}
      >
        {product.name}
      </div>
      {code ? (
        <BarcodeSvg symbol={code} module={size.module} barHeight={size.barHeight} maxWidth={size.width - padX * 2} />
      ) : (
        <div style={{ fontSize: `${2 * k}mm`, padding: `${size.barHeight / 3}mm 0`, border: "0.2mm dashed #000", width: "100%" }}>No barcode</div>
      )}
      {hasPrice ? (
        <div style={{ display: "flex", alignItems: "baseline", justifyContent: "center", gap: `${1.8 * k}mm`, whiteSpace: "nowrap", lineHeight: 1.1 }}>
          {prices.mrp !== null ? (
            <span style={{ fontSize: `${(prices.price === null ? 2.7 : 2.15) * k}mm`, fontWeight: prices.price === null ? 800 : 500 }}>MRP {prices.mrp}</span>
          ) : null}
          {prices.price !== null ? (
            <span style={{ fontSize: `${2.7 * k}mm`, fontWeight: 800 }}>
              {prices.mrp !== null ? <span style={{ fontSize: `${1.8 * k}mm`, fontWeight: 600 }}>Price </span> : null}
              {prices.price}
              {prices.plusGst ? <span style={{ fontSize: `${1.7 * k}mm`, fontWeight: 600 }}> + GST</span> : null}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** Rough width of a line of text, in em (Arial), so a long name can shrink to fit before it is cut. */
function textEm(text: string, bold: boolean): number {
  let em = 0;
  for (const ch of text) {
    if (ch === " ") em += 0.28;
    else if (/[A-Z0-9₹]/.test(ch)) em += bold ? 0.7 : 0.66;
    else if (/[ilIjt.,'|:;!]/.test(ch)) em += 0.26;
    else if (/[mwMW]/.test(ch)) em += 0.86;
    else em += bold ? 0.58 : 0.53;
  }
  return em;
}

/** Font size that fits a line `em` wide in `width` mm: `size`, or smaller down to `min` (past that it is cut with "…"). */
function fitFont(em: number, width: number, size: number, min: number): number {
  return em <= 0 ? size : Math.max(min, Math.min(size, width / em));
}

// Arial with line-height 1.25: the baseline sits 0.97 em below the top of the line box,
// capitals stand 0.716 em tall. Lines are placed by baseline, so a shrunk name keeps its line.
const LINE_HEIGHT = 1.25;
const BASELINE = 0.97;
const CAP = 0.716;

/**
 * A long, thin jewellery tag (100 × 12 mm): shop name, product name and price on the left,
 * the barcode next to them and a blank tail that wraps round the piece. Sizes follow the
 * shop's tag spec: 1.8 / 2.3 / 3.3 mm text, 7.5 mm bars from 1 mm down, digits on a 10 mm baseline.
 */
function StripLabel({
  product,
  size,
  strip,
  options,
  shopName,
  chargesGst,
  code,
}: {
  product: LabelProduct;
  size: LabelSize;
  strip: NonNullable<LabelSize["strip"]>;
  options: LabelOptions;
  shopName: string;
  chargesGst: boolean;
  code: BarcodeSymbol | null;
}) {
  const { margin, textWidth, gap, barcodeWidth } = strip;
  const prices = labelPrices(product, options, chargesGst);
  // With a selling price too, MRP is printed smaller beside it (sizes in em of the price line).
  const both = prices.mrp !== null && prices.price !== null;
  const mrpScale = both ? 2 / 3 : 1;
  const priceEm =
    (prices.mrp !== null ? textEm(`MRP ${prices.mrp}`, !both) * mrpScale : 0) +
    (both ? 0.28 : 0) +
    (prices.price !== null ? textEm(prices.price, true) : 0) +
    (prices.plusGst ? textEm(" + GST", true) * 0.5 : 0);

  // Each line: nominal size (for spacing), the space above its capitals, what it shows, and how
  // wide it is in em (to shrink it to fit) with the smallest size allowed.
  const rows: Array<{ key: string; size: number; above: number; node: React.ReactNode; em: number; min: number }> = [];
  if (options.shop && shopName) {
    rows.push({ key: "shop", size: 1.8, above: 0, node: shopName, em: textEm(shopName.toUpperCase(), true), min: 1.3 });
  }
  rows.push({ key: "name", size: 2.3, above: 1.15, node: product.name, em: textEm(product.name, false), min: 1.7 });
  if (priceEm > 0) {
    rows.push({
      key: "price",
      size: 3.3,
      above: 2,
      // A price is never cut short: it shrinks as far as it must.
      em: priceEm,
      min: 1,
      node: (
        <>
          {prices.mrp !== null ? <span style={both ? { fontSize: `${mrpScale}em`, fontWeight: 500 } : undefined}>MRP {prices.mrp}</span> : null}
          {both ? " " : null}
          {prices.price !== null ? <span>{prices.price}</span> : null}
          {prices.plusGst ? <span style={{ fontSize: "0.5em", fontWeight: 600 }}> + GST</span> : null}
        </>
      ),
    });
  }

  // Stack the lines by baseline, then centre the block a little above the middle (room for descenders).
  let y = 0;
  const placed = rows.map((row, i) => {
    y += i === 0 ? 0 : row.above;
    y += row.size * CAP;
    return { row, baseline: y };
  });
  const shift = size.height * 0.4625 - y / 2;

  const barsLeft = margin + textWidth + gap;
  const m = code ? Math.min(size.module, barcodeWidth / code.modules.length) : size.module;
  return (
    <div
      style={{
        boxSizing: "border-box",
        position: "relative",
        width: `${size.width}mm`,
        height: `${size.height}mm`,
        overflow: "hidden",
        background: "#fff",
        color: "#000",
        fontFamily: SANS,
      }}
    >
      {placed.map(({ row, baseline }) => {
        const font = fitFont(row.em, textWidth, row.size, row.min);
        return (
          <div
            key={row.key}
            style={{
              position: "absolute",
              left: `${margin}mm`,
              width: `${textWidth}mm`,
              top: `${(shift + baseline - font * BASELINE).toFixed(3)}mm`,
              fontSize: `${font.toFixed(3)}mm`,
              lineHeight: LINE_HEIGHT,
              fontWeight: row.key === "name" ? 400 : 700,
              textTransform: row.key === "shop" ? "uppercase" : undefined,
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            {row.node}
          </div>
        );
      })}
      {code ? (
        <div style={{ position: "absolute", top: "1mm", left: `${(barsLeft - quietZone(code.kind).left * m).toFixed(3)}mm` }}>
          <BarcodeSvg symbol={code} module={m} barHeight={size.barHeight} maxWidth={Infinity} digits={{ size: 2.2, baseline: 10 }} guardDrop={1} />
        </div>
      ) : (
        <div
          style={{
            position: "absolute",
            top: "2.5mm",
            left: `${barsLeft}mm`,
            width: `${barcodeWidth}mm`,
            height: "7mm",
            border: "0.2mm dashed #000",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            fontSize: "2mm",
          }}
        >
          No barcode
        </div>
      )}
    </div>
  );
}

/**
 * Every page of a print run: one label per page on a roll, or a grid of stickers per A4 sheet
 * (with dashed sticker outlines on screen only). Needs the CSS from labelPrintCss() on the page.
 */
export function LabelPages({
  pages,
  size,
  options,
  shopName,
  chargesGst,
}: {
  pages: Array<Array<{ slot: number; label: { product: LabelProduct; symbol: BarcodeSymbol } }>>;
  size: LabelSize;
  options: LabelOptions;
  shopName: string;
  chargesGst: boolean;
}) {
  const sheet = size.sheet;
  const label = (l: { product: LabelProduct; symbol: BarcodeSymbol }) => (
    <BarcodeLabel product={l.product} symbol={l.symbol} size={size} options={options} shopName={shopName} chargesGst={chargesGst} />
  );
  return (
    <div className="label-pages">
      {pages.map((page, pi) =>
        sheet ? (
          <div key={pi} className="label-page" aria-label={`Sheet ${pi + 1}`}>
            {Array.from({ length: sheet.cols * sheet.rows }, (_, slot) => {
              const pos = slotPosition(size, slot);
              return (
                <div
                  key={`o${slot}`}
                  className="label-slot-outline"
                  style={{ left: `${pos.left}mm`, top: `${pos.top}mm`, width: `${size.width}mm`, height: `${size.height}mm` }}
                />
              );
            })}
            {page.map(({ slot, label: l }) => {
              const pos = slotPosition(size, slot);
              return (
                <div key={slot} className="label-slot" style={{ left: `${pos.left}mm`, top: `${pos.top}mm` }}>
                  {label(l)}
                </div>
              );
            })}
          </div>
        ) : (
          <div key={pi} className="label-page">
            {label(page[0].label)}
          </div>
        ),
      )}
    </div>
  );
}

/**
 * Page size and print rules for a label size. Built only from the fixed sizes in
 * lib/products/labels (no user input), so it is safe to inject as a <style> tag.
 */
export function labelPrintCss(size: LabelSize): string {
  const roll = size.sheet === null;
  const pageW = roll ? size.width : 210;
  const pageH = roll ? size.height : 297;
  return `
@page { size: ${pageW}mm ${pageH}mm; margin: 0; }
.label-pages { display: flex; flex-direction: column; align-items: center; gap: ${roll ? 4 : 8}mm; padding: 6mm 0 14mm; }
.label-page { position: relative; width: ${pageW}mm; height: ${pageH}mm; background: #fff; overflow: hidden;
  box-shadow: 0 1px 3px rgb(0 0 0 / 0.18), 0 10px 30px rgb(0 0 0 / 0.08); }
.label-slot { position: absolute; }
.label-slot-outline { position: absolute; box-sizing: border-box; border: 0.25mm dashed #d4d4d8; border-radius: 1.5mm; }
@media print {
  html, body { margin: 0 !important; padding: 0 !important; background: #fff !important; }
  .label-pages { display: block; padding: 0; gap: 0; }
  .label-page { box-shadow: none; break-after: page; page-break-after: always; }
  .label-page:last-child { break-after: auto; page-break-after: auto; }
  .label-slot-outline { display: none; }
}
`;
}
