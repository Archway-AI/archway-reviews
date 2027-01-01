// React 19 keeps JSX types under `React.JSX`. Import this once to type the Archway elements there:
//   import type {} from "@archwayai/reviews-widgets/react";

import type { ArchwayIntrinsicElements } from "./jsx.js";

declare module "react" {
  namespace JSX {
    interface IntrinsicElements extends ArchwayIntrinsicElements {}
  }
}
