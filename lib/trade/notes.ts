/** Small printable notes shared by the bill and the screens (no imports: safe for every renderer). */

/** "Mixed supply: taxed at 18% (highest item: Perfume 100 ml)". */
export function kitTaxNote(highestRate: number, setBy: string | null): string {
  return `Mixed supply: taxed at ${highestRate}% (highest item${setBy ? `: ${setBy}` : ""})`;
}
