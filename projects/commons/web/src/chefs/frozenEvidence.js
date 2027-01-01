// Measured cooks beside what frozen.js makes of the same cook. frozen.test.js replays every
// one and fails if a `model` value here is out of date, so the science page can quote them.

export const SOURCES = {
  kansas: 'https://hdl.handle.net/2097/4571',
  patties: 'https://www.jstage.jst.go.jp/article/fstr/6/2/6_2_130/_pdf',
  rest: 'https://steakadvisor.com/steak-cooking/how-long-to-let-steak-rest-after-cooking/',
  oven: 'https://www.americastestkitchen.com/cooksillustrated/how-tos/8741-the-science-of-cooking-frozen-steaks',
  freezing: 'https://www.fsis.usda.gov/food-safety/safe-food-handling-and-preparation/food-safety-basics/freezing-and-food-safety',
};

// Obuz and Dikeman, Kansas State, 2002: 1 inch steaks on a belt grill, 93 °C plates on both
// faces, minutes to a 70 °C center. The paper gives neither the starting temperature nor the
// gap between the belts; 4 °C, -18 °C and the 21.6 mm gap of a sister protocol are assumed.
export const GRILLED = [
  { name: '1″ steak, thawed', startC: 4, measured: 9.02, model: 9.25 },
  { name: '1″ steak, frozen', startC: -18, measured: 13.13, model: 13.38 },
];

// Zorrilla and Singh, 2000: frozen beef patties pressed to 11 mm between two hot plates.
// Seconds for the center to pass 60 °C, read off figures 2 and 3.
export const PATTIES = [
  { name: 'Frozen patty, 177°C and 163°C plates', startC: -19, measured: 119, model: 150 },
  { name: 'Frozen patty, 221°C and 204°C plates', startC: -18, measured: 110, model: 149 },
];

// SteakAdvisor: thawed steaks in cast iron, flipped every 30 s and pulled at 110 °F with the
// probe left in. Average climb during the rest, °F. One cook, number of steaks not given.
export const RESTED = [
  { inches: 1, measured: 24, model: 23.7 },
  { inches: 1.25, measured: 25, model: 24.9 },
  { inches: 1.5, measured: 25, model: 25.5 },
  { inches: 1.75, measured: 26, model: 26.2 },
  { inches: 2, measured: 28, model: 26.6 },
];
