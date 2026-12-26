// Runs once around a test run: refuses a wrong REVIEWSMITH_CHECKOUT, and says in words what a run without one
// left out, at its end, where it is read.
import { assertCheckout, CHECKOUT } from "./reviewsmith.ts";

export default function setup(): (() => void) | undefined {
  if (CHECKOUT !== null) {
    assertCheckout(CHECKOUT);
    return undefined;
  }
  return () =>
    console.log(
      "\nREVIEWSMITH_CHECKOUT is not set: the tests against a real Reviewsmith server were skipped. To run them, set" +
        "\nit to the absolute path of a Reviewsmith checkout with its dependencies installed.\n",
    );
}
