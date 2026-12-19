import { describe, expect, it } from "vitest";
import { fixtureBundle, fixtureItem } from "./fixtures";
import { lineSavingPaise, mrpSavingsPaise } from "./savings";
import { buildInvoiceSheet } from "./sheet";
import { buildInvoiceView } from "./view";

describe("MRP savings", () => {
  it("C01: atta at ₹480 against MRP ₹520 saves ₹40; items without MRP add nothing", () => {
    expect(
      mrpSavingsPaise([
        { mrpPaise: 520_00, quantity: 1, totalPaise: 480_00 },
        { mrpPaise: null, quantity: "1.5", totalPaise: 240_00 },
        { mrpPaise: 135_00, quantity: 1, totalPaise: 135_00 },
      ]),
    ).toBe(40_00);
  });

  it("counts quantity and line discounts, and never goes negative for a line above MRP", () => {
    expect(lineSavingPaise({ mrpPaise: 10_00, quantity: 4, totalPaise: 36_00 })).toBe(4_00);
    expect(lineSavingPaise({ mrpPaise: 100_00, quantity: 1, totalPaise: 110_00 })).toBe(0);
    expect(mrpSavingsPaise([{ mrpPaise: 100_00, quantity: 1, totalPaise: 110_00 }, { mrpPaise: 50_00, quantity: 2, totalPaise: 90_00 }])).toBe(10_00);
  });

  it("counts a free item at its full MRP and rounds weighed quantities to the paisa", () => {
    expect(lineSavingPaise({ mrpPaise: 299_00, quantity: 1, totalPaise: 0 })).toBe(299_00);
    expect(lineSavingPaise({ mrpPaise: 99_99, quantity: "1.255", totalPaise: 120_00 })).toBe(5_49);
    expect(lineSavingPaise({ mrpPaise: 0, quantity: 1, totalPaise: 0 })).toBe(0);
  });
});

describe("MRP and \"You saved\" on the bill", () => {
  // Two packs at ₹590 each (₹1,180 for the line) against an MRP of ₹650; a second line with no MRP.
  const bundle = fixtureBundle({
    items: [fixtureItem(1, "intra", { mrp_paise: 650_00 }), fixtureItem(2, "intra", { mrp_paise: null })],
  });
  const view = buildInvoiceView(bundle);

  it("shows the MRP on the line sold below it and the saving for the bill", () => {
    expect(view.lines.map((l) => l.mrpPaise)).toEqual([650_00, null]);
    expect(view.savedPaise).toBe(1_300_00 - 1_180_00);
  });

  it("prints both on the A4 bill", () => {
    const sheet = buildInvoiceSheet(view);
    expect(sheet.rows[0].cells[1]).toBe("Basmati Rice 5kg pack 1 (MRP 650.00)");
    expect(sheet.rows[1].cells[1]).toBe("Basmati Rice 5kg pack 2");
    expect(sheet.saved).toBe("You saved Rs 120.00 on MRP");
  });

  it("prints nothing when no line has an MRP above its price", () => {
    const plain = buildInvoiceView(fixtureBundle({ items: [fixtureItem(1, "intra", { mrp_paise: 590_00 })] }));
    expect(plain.savedPaise).toBe(0);
    expect(plain.lines[0].mrpPaise).toBeNull();
    expect(buildInvoiceSheet(plain).saved).toBeNull();
  });
});
