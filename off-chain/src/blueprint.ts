import { bundledBlueprint } from "./blueprint.generated.js";

// The on-chain blueprint (CIP-57), inlined at build time from
// ../blueprint/plutus.json by scripts/bundle-blueprint.mjs, so the package
// always carries its validators and consumers never supply them.

/**
 * Shape of the blueprint the on-chain `aiken build` writes. Only the fields
 * this library reads are named.
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/**
 * Compiled code of the validator whose title ends in `suffix` (Aiken titles
 * are "<module>.<validator>.<purpose>").
 */
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find((v) => v.title === suffix || v.title.endsWith(`.${suffix}`));
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(`Validator "${suffix}" not found in blueprint. Available: ${known}`);
  }
  return validator.compiledCode;
}

export { bundledBlueprint };

export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}
