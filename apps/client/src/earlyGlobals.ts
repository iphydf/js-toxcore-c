// Hermes doesn't have `Symbol.dispose` yet. We define it here before any class
// with a dispose method is evaluated.
if (Symbol.dispose === undefined) {
  Object.defineProperty(Symbol, "dispose", { value: Symbol("Symbol.dispose") });
}
