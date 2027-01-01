// Measured cooks beside what fish.js makes of the same cook. fish.test.js replays each one and
// fails if a `model` value here is out of date, so the science page can quote them.

export const FISH_SOURCES = {
  cod: 'https://doi.org/10.1016/j.foodcont.2019.03.001',
  salmon: 'https://doi.org/10.1111/1750-3841.12011',
  whole: 'https://www.americastestkitchen.com/recipes/12617-whole-roasted-branzino',
  fda: 'https://www.fda.gov/food/buy-store-serve-safe-food/selecting-and-serving-fresh-and-frozen-seafood-safely',
};

// Minutes for the center to reach 60 °C, read off the papers' figures.
export const BAKED = [
  // Blikra, Skipnes and Feyissa, 2019, figure 5: cod blocks on a tray in a fan oven. The oven's
  // heat transfer, 55 W/(m²·K), was measured with a metal cylinder.
  { name: 'Cod, 11.5 mm thick, 147°C fan oven', measured: 3.1, model: 2.84,
    cook: { mm: 11.5, sides: [24, 33], startC: 20, ovenC: 146.8, h: 55 } },
  { name: 'Cod, 13.4 mm thick, 147°C fan oven', measured: 3.5, model: 3.23,
    cook: { mm: 13.36, sides: [24.2, 33.4], startC: 20, ovenC: 146.8, h: 55 } },
  // Brookmire et al., 2013, figure 3: salmon fillets wrapped in foil in a home oven. Its heat
  // transfer wasn't measured; 14 matches this cook.
  { name: 'Salmon in foil, 15 mm thick, 190°C home oven', measured: 14.7, model: 14.87, salmon: true,
    cook: { mm: 15, sides: [60, 100], startC: 1.5, ovenC: 190, h: 14 } },
];

// America's Test Kitchen: whole 1½ to 2 lb branzino or snapper at 500 °F until it reads 140 °F.
// No thickness given; the model's times are for 1¼ and 1¾ inches.
export const WHOLE = { recipe: [15, 20], inches: [1.25, 1.75], model: [14, 25] };
