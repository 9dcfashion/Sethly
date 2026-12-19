import { describe, expect, it } from "vitest";
import { lineSavingPaise, mrpSavingsPaise } from "./savings";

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
