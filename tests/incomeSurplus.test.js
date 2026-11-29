import { describe, expect, it } from "vitest";
import { runDeterministicProjection } from "../src/core/projection.js";
import { runMonteCarlo } from "../src/core/monteCarlo.js";

const base = {
  age: 75,
  retirementAge: 65,
  rrspStart: 0,
  tfsaStart: 0,
  nonregStart: 0,
  acbStart: 0,
  baseSpending: 0,
  grossEmploymentIncome: 0,
  inflation: 0,
  growth: 0,
  provCode: "ON",
  cppScenarioAge: 65,
  selectedCPPMonthly: 0,
  oasPercent: 1,
  rrifStartAge: 72,
  enforceRrifMin: false,
};

async function project(overrides) {
  const params = { ...base, ...overrides };
  const { results } = await runDeterministicProjection({
    ...params,
    activeSchedule: [],
    lifeExpectancy: params.age,
    effectiveStrategy: "tfsa-rrsp-nonreg",
  });
  const mc = await runMonteCarlo({
    ...params,
    spendingSchedule: [],
    projectionAge: params.age,
    strategy: "tfsa-rrsp-nonreg",
    trials: 1,
    volatility: 0,
    inflationVolatility: 0,
    seed: 1,
  });
  return { row: results[0], mc };
}

describe("retirement income and OAS recovery", () => {
  it.each([
    ["benefits", { selectedCPPMonthly: 1000, enableGIS: true }],
    [
      "mandatory RRIF withdrawals",
      { rrspStart: 1000000, enforceRrifMin: true },
    ],
  ])("saves surplus from %s with matching cost basis", async (_, params) => {
    const { row, mc } = await project(params);
    const surplus = row.cpp + row.oas + row.gis + row.drawRRSP - row.incomeTax;
    expect(row.contribNonReg).toBeCloseTo(surplus, 5);
    expect(row.nonreg).toBeCloseTo(surplus, 5);
    expect(row.acb).toBeCloseTo(surplus, 5);
    expect(mc.assetP50[0]).toBeCloseTo(row.total, 5);
  });

  it.each([0, 60000, 100000])(
    "settles clawback against surplus or withdrawals at spending %i",
    async (baseSpending) => {
      const { row, mc } = await project({
        selectedCPPMonthly: 10000,
        tfsaStart: 50000,
        baseSpending,
      });
      const netIncome = row.cpp + row.oas - row.incomeTax;
      expect(row.oasClawback).toBeGreaterThan(0);
      expect(row.total).toBeCloseTo(
        50000 + netIncome - baseSpending - row.oasClawback,
        4,
      );
      expect(row.acb).toBeCloseTo(row.contribNonReg, 5);
      expect(mc.assetP50[0]).toBeCloseTo(row.total, 4);
      expect(mc.avgClawback).toBeCloseTo(row.oasClawback, 5);
      expect(mc.successRate).toBe(1);
    },
  );

  it("uses partial surplus before drawing assets for clawback", async () => {
    const params = { selectedCPPMonthly: 10000, tfsaStart: 50000 };
    const { row: baseline } = await project(params);
    const netIncome = baseline.cpp + baseline.oas - baseline.incomeTax;
    const baseSpending = netIncome - baseline.oasClawback / 2;
    const { row, mc } = await project({ ...params, baseSpending });
    expect(row.contribNonReg).toBeCloseTo(0, 5);
    expect(row.drawTFSA).toBeCloseTo(row.oasClawback / 2, 5);
    expect(mc.assetP50[0]).toBeCloseTo(row.total, 5);
  });

  it("accounts for clawback feedback from taxable withdrawals", async () => {
    const { row, mc } = await project({
      selectedCPPMonthly: 7000,
      rrspStart: 200000,
      baseSpending: 120000,
    });
    expect(row.oasClawback).toBeGreaterThan(0);
    expect(row.clawbackIterations).toBeGreaterThan(1);
    expect(row.total).toBeCloseTo(
      200000 + row.cpp + row.oas - row.incomeTax - 120000 - row.oasClawback,
      1,
    );
    expect(mc.assetP50[0]).toBeCloseTo(row.total, 5);
  });

  it("includes clawback triggered by the final taxable draw when assets run out", async () => {
    const { row, mc } = await project({
      selectedCPPMonthly: 7000,
      rrspStart: 30000,
      baseSpending: 200000,
    });
    const expectedClawback = Math.min(
      row.oas,
      Math.max(0, row.taxableIncome - 90997) * 0.15,
    );
    expect(expectedClawback).toBeGreaterThan(0);
    expect(row.oasClawback).toBeCloseTo(expectedClawback, 5);
    expect(row.netShortfall).toBeCloseTo(
      200000 -
        (row.cpp + row.oas + row.drawRRSP - row.incomeTax) +
        expectedClawback,
      4,
    );
    expect(mc.avgClawback).toBeCloseTo(expectedClawback, 5);
    expect(mc.successRate).toBe(0);
  });

  it.each([0, 10000])(
    "preserves spending shortfall when clawback is %s",
    async (selectedCPPMonthly) => {
      const { row, mc } = await project({
        selectedCPPMonthly,
        baseSpending: 200000,
      });
      const expected =
        200000 - (row.cpp + row.oas - row.incomeTax) + row.oasClawback;
      expect(row.netShortfall).toBeCloseTo(expected, 5);
      expect(row.depleted).toBe(true);
      expect(mc.successRate).toBe(0);
    },
  );
});
