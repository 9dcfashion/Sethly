/**
 * Ready-made sets of quick billing buttons, added in one tap from Settings or
 * onboarding, for several kinds of shop. Each set has a suggested GST rate
 * (rates after the 22 September 2025 changes) that the owner can change before
 * adding, and every button can be edited later. These are starting points to
 * confirm with a CA, not tax advice. HSN is left blank where it differs by item.
 */
export interface QuickItemTemplate {
  name: string;
  gstRate: number;
  hsnCode: string | null;
  unitCode: string;
  priceIncludesTax: boolean;
}

export interface QuickItemPack {
  key: string;
  label: string;
  description: string;
  /** The suggested rate for every button in the set. */
  gstRate: number;
  /** Shown next to the rate, e.g. a price limit for the rate. */
  rateNote: string | null;
  /** A product name example for this kind of shop, used as a placeholder. */
  exampleProduct: string;
  /**
   * What onboarding suggests: "products" (in Products and Stock, a price each) or
   * "buttons" (billing buttons, price typed at the counter, e.g. jewellery priced
   * piece by piece). The owner can pick the other.
   */
  defaultUse: "products" | "buttons";
  items: QuickItemTemplate[];
}

function pack(
  p: Omit<QuickItemPack, "items" | "defaultUse"> & {
    hsnCode?: string | null;
    unitCode?: string;
    priceIncludesTax?: boolean;
    defaultUse?: QuickItemPack["defaultUse"];
  },
  names: string[],
): QuickItemPack {
  const { hsnCode = null, unitCode = "PCS", priceIncludesTax = true, defaultUse = "products", ...rest } = p;
  return {
    ...rest,
    defaultUse,
    items: names.map((name) => ({ name, gstRate: p.gstRate, hsnCode, unitCode, priceIncludesTax })),
  };
}

export const QUICK_ITEM_PACKS: QuickItemPack[] = [
  pack(
    {
      key: "jewellery",
      label: "Jewellery",
      description:
        "Necklace, finger ring, bracelet, earrings and more. HSN 7117 (imitation jewellery), rate before GST.",
      gstRate: 3,
      rateNote: null,
      exampleProduct: "Kundan Necklace Set",
      hsnCode: "7117",
      priceIncludesTax: false,
      defaultUse: "buttons", // each piece is priced on the day
    },
    [
      "Necklace",
      "Necklace Set",
      "Finger Ring",
      "Bracelet",
      "Earrings",
      "Jhumka",
      "Bangles",
      "Kada",
      "Pendant",
      "Pendant Set",
      "Chain",
      "Mangalsutra",
      "Anklet (Payal)",
      "Toe Ring",
      "Nose Pin",
      "Maang Tikka",
      "Choker",
      "Brooch",
      "Hair Accessories",
      "Jewellery Set",
    ],
  ),
  pack(
    {
      key: "clothing",
      label: "Clothing",
      description: "Shirts, jeans, kurtis, sarees, kids wear and more. Price includes GST.",
      gstRate: 5,
      rateNote:
        "5% for a piece sold at ₹2,500 or less, 18% above that. Change the rate on any costlier button.",
      exampleProduct: "Cotton Shirt, Blue, L",
    },
    [
      "Shirt",
      "T-Shirt",
      "Trousers",
      "Jeans",
      "Shorts",
      "Kurta",
      "Kurti",
      "Saree",
      "Salwar Suit",
      "Lehenga",
      "Dupatta",
      "Leggings",
      "Top",
      "Dress",
      "Kids Wear",
      "Nightwear",
      "Innerwear",
      "Track Pants",
      "Jacket",
      "Sweater",
    ],
  ),
  pack(
    {
      key: "footwear",
      label: "Footwear",
      description: "Chappals, sandals, shoes and more, sold by the pair. Price includes GST.",
      gstRate: 5,
      rateNote:
        "5% for a pair sold at ₹2,500 or less, 18% above that. Change the rate on any costlier button.",
      exampleProduct: "Running Shoes, Size 9",
      unitCode: "PRS",
    },
    [
      "Chappal",
      "Slippers",
      "Sandals",
      "Shoes",
      "Sports Shoes",
      "Formal Shoes",
      "School Shoes",
      "Kids Footwear",
      "Heels",
      "Boots",
    ],
  ),
  pack(
    {
      key: "personal-care",
      label: "Personal care",
      description: "Soap, shampoo, toothpaste, hair oil and toothbrush. Price includes GST.",
      gstRate: 5,
      rateNote:
        "5% for these everyday items. Make-up and perfumes are usually 18%: add those separately.",
      exampleProduct: "Bath Soap 125 g",
    },
    ["Soap", "Shampoo", "Toothpaste", "Toothbrush", "Hair Oil"],
  ),
  pack(
    {
      key: "mobile",
      label: "Mobiles & accessories",
      description: "Phones, chargers, cables, earphones, covers and more. Price includes GST.",
      gstRate: 18,
      rateNote: null,
      exampleProduct: "Fast Charger 25W",
    },
    [
      "Mobile Phone",
      "Charger",
      "Data Cable",
      "Earphones",
      "Power Bank",
      "Screen Guard",
      "Back Cover",
      "Memory Card",
      "Smart Watch",
      "Repair Service",
    ],
  ),
];

export function findPack(key: string): QuickItemPack | undefined {
  return QUICK_ITEM_PACKS.find((p) => p.key === key);
}

/** Templates from a pack that the shop does not have yet (names compared case-insensitively). */
export function missingFromPack(pack: QuickItemPack, existingNames: string[]): QuickItemTemplate[] {
  const have = new Set(existingNames.map((n) => n.trim().toLowerCase()));
  return pack.items.filter((t) => !have.has(t.name.toLowerCase()));
}
