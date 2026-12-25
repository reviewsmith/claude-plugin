// Runs once around a test run: refuses a wrong REVIEWDESK_CHECKOUT, and says in words what a run without one
// left out, at its end, where it is read.
import { assertCheckout, CHECKOUT } from "./reviewdesk.ts";

export default function setup(): (() => void) | undefined {
  if (CHECKOUT !== null) {
    assertCheckout(CHECKOUT);
    return undefined;
  }
  return () =>
    console.log(
      "\nREVIEWDESK_CHECKOUT is not set: the tests against a real Reviewdesk server were skipped. To run them, set" +
        "\nit to the absolute path of a Reviewdesk checkout with its dependencies installed.\n",
    );
}
