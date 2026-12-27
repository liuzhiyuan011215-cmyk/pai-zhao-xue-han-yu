declare module "*.css";

// The verbatim liquid-glass engine reads this standard CSS property,
// which this TypeScript DOM lib version does not declare yet.
interface CSSStyleDeclaration {
  boxDecorationBreak: string;
}
