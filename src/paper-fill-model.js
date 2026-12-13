'use strict';

const EPSILON = 1e-6;

function validFees(fees) {
  return Number.isFinite(fees?.rate) && fees.rate >= 0 && fees.rate <= 1
    && Number.isFinite(fees?.exponent) && fees.exponent >= 0;
}

function fixedSharePlan(book, budget, fees, allowPrice, targetShares) {
  if (!book || !validFees(fees) || !(budget > 0) || typeof allowPrice !== 'function'
    || !(Number(targetShares) > 0)) return null;

  let shares = 0;
  let cost = 0;
  let totalFees = 0;
  const fills = [];

  for (const level of book.asks || []) {
    const price = Number(level.price);
    const size = Number(level.size);
    if (!Number.isFinite(price) || price <= 0 || price >= 1
      || !Number.isFinite(size) || size <= 0 || !allowPrice(price)) continue;

    const feePerShare = fees.rate * (price * (1 - price)) ** fees.exponent;
    const availableBudget = Math.max(0, budget - cost - totalFees - 0.00001);
    const fillShares = Math.min(
      targetShares - shares,
      size,
      availableBudget / (price + feePerShare),
    );
    if (fillShares <= EPSILON) continue;

    const fee = Number((fillShares * feePerShare).toFixed(5));
    shares += fillShares;
    cost += fillShares * price;
    totalFees += fee;
    fills.push({ price, shares: fillShares, fee });
    if (shares >= targetShares - EPSILON) break;
  }

  if (shares < targetShares - EPSILON || cost + totalFees > budget + EPSILON) return null;
  return {
    shares: Number(targetShares),
    cost,
    fees: totalFees,
    fills,
    entryPrice: cost / shares,
  };
}

module.exports = { fixedSharePlan };
