export function validUsd(value: unknown, max: number): value is number {
  return typeof value === 'number' && value >= 0.01 && value <= max && Number(value.toFixed(2)) === value;
}
