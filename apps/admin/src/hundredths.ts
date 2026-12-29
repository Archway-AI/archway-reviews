// Discount provider amounts, minimum orders and USD lift metrics are fixed
// hundredths, independent of the ISO minor unit used for checkout and attribution.
const scale = 10 ** 2;
export const fromHundredths = (value: number) => value / scale;
export const toHundredths = (value: number) => Math.round(value * scale);
