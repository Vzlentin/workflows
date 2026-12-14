// The property-based setup of the tests: one seed, one propTest that runs in `vp test`, and shared generators.
import { type Gen, gen } from "@anomaly/tear/pbt";
import { createVitestPropTest } from "@anomaly/tear/pbt/vitest";
import { test } from "vite-plus/test";

/** The seed of every property, so that CI runs the same cases. `PBT_SEED` replaces it for a replay. */
export const SEED = 20_261_214;

/** A test that runs a Tear property. */
export const propTest = createVitestPropTest(test);

/** A string of the characters `chars`. */
export function stringFrom(chars: string, minLength: number, maxLength: number): Gen<string> {
	return gen.stringOf(gen.constantFrom(...chars.split("")), { minLength, maxLength });
}
