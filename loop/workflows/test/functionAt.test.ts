import { describe, expect, it } from "vite-plus/test";

import { functionAt } from "../lib/functionAt.ts";

/** The function of the one line of `text` that has `HERE`, in braces or in code whose braces it closes. */
const at = (file: string, text: string) =>
  functionAt(
    file,
    `${text}}}}}\n`,
    text.split("\n").findIndex((line) => line.includes("HERE")) + 1,
  );

describe("the function a line is in", () => {
  it.each([
    ["its body", "pub fn push(v: u8) {\n  HERE;\n}\n", "push"],
    ["its first line", "fn a() {}\npub fn push(v: [u8; 4]) -> u8 { HERE }\n", "push"],
    ["a line of its parameters", "fn push(\n  v: u8, // HERE\n) {\n}\n", "push"],
    [
      "a closure in it",
      "fn push() {\n  if let Some(v) = b() {\n    c::d(v, |e| {\n HERE\n",
      "push",
    ],
    ["one in another", "fn a() {\n  fn b() {\n    HERE\n  }\n}\n", "b"],
    ["the other, after it", "fn a() {\n  fn b() {\n  }\n  HERE\n}\n", "a"],
    ["a method", "impl<'a> Ring<'a> {\n  fn push(&'a self) {\n    HERE\n  }\n}\n", "push"],
    ["no function, after one", "fn a() {\n  '}';\n}\nconst A: u8 = 1; // HERE\n", null],
    ["a name that is a word of Rust", "fn r#type() {\n  HERE\n}\n", "type"],
    ["a comment's words", 'fn a() {\n  /* }\n fn b() {\n */ let s = r#"}"}"#;\n HERE\n', "a"],
  ])("in Rust is that of %s", (_, text, name) => {
    expect(at("src/ring.rs", text)).toBe(name);
  });

  it.each([
    ["its type on the line before", "static int\npush(struct ring *r)\n{\n  HERE\n}\n", "push"],
    ["a long condition", "int push(int *p)\n{\n  if (p &&\n      check(p)) {\n    HERE\n", "push"],
    ["a macro's loop", "int push(int v)\n{\n  list_for_each(p, head) {\n    HERE\n", "push"],
    [
      "old code in a comment",
      "int push() {\n  /* old:\n  int b(int x) {\n  */\n  HERE\n}\n",
      "push",
    ],
    ["one of two headers", "#ifdef A\nint a(int v) {\n#else\nint b() {\n#endif\n  HERE\n}\n", "a"],
    [
      "a macro before",
      'LICENSE("}")\n__attribute__((hot(1))) int push(int v) {\n  HERE\n}\n',
      "push",
    ],
    ["a struct it returns", "struct ring *make(int n) {\n  HERE\n}\n", "make"],
    ["the other header", "#if A\nint a(int v) {\n#else\nint b() { // HERE\n#endif\n}\n", "b"],
    ["a branch before", "#if 0\nint a() {\n#else\nint b() {\n  HERE\n}\n#endif\n", "b"],
    ["no function", "int a(int v) {\n}\nstatic int table[] = {\n  HERE\n};\n", null],
  ])("in C is found past %s", (_, text, name) => {
    expect(at("src/ring.c", text)).toBe(name);
  });

  it.each([
    ["void on(std::function<void(int)> cb) {", "on"],
    ["void set(void (*cb)(int))\n  {", "set"],
    ["explicit Ring(int n) : n_(n), data_(new int[n]) {", "Ring"],
    ["int push(int v = std::min(a, b)) {", "push"],
    ["int get(int a) const noexcept(true) {", "get"],
    ["~Ring() {", "~Ring"],
    ["bool operator==(const Ring &o) const {", "operator=="],
    ["int operator()(int v) {", "operator()"],
    ["Ring &operator<<(std::vector<int> v) {", "operator<<"],
    ["explicit operator bool() const {", "operator bool"],
    ["int operator_count(int a) {", "operator_count"],
    ["operator_t *make(void) {", "make"],
    ["void lock() EXCLUSIVE_LOCKS_REQUIRED(mu_) {", "lock"],
    ["void f() noexcept(noexcept(g(std::declval<T>()))) {", "f"],
    // What it returns is around it, or a macro that could be it is beside it.
    ["int (*rows(void))[3] {", null],
    ["void (*signal(int n, void (*cb)(int)))(int) {", null],
    ["void lock() requires_lock(mu_) {", null],
    ["auto make() -> std::function<void()> {", "make"],
    ["template <class T> std::vector<T> all(T v,\n    int n) {", "all"],
    // It sets a member with braces, which this doesn't read.
    ["Ring(int n) : n_{n}, m_(n) {", null],
  ])("in a class is that of %s", (header, name) => {
    const text = `namespace a {\nclass Ring : public B<int()> {\npublic:\n  int first() { return 1; }\n  ${header}\n    HERE\n  }\n};\n}\n`;
    expect(at("src/ring.hpp", text)).toBe(name);
  });

  it("is a method's outside its class too, without the class", () => {
    expect(at("src/ring.cpp", "bool Ring::push(int v) {\n  HERE\n}\n")).toBe("push");
  });

  it.each([
    ["module fifo #(parameter W = 8) (\n  input clk // HERE\n);\nendmodule\n", "fifo"],
    ["module m;\nfunction automatic logic [3:0] next(input a);\n  HERE\nendfunction\n", "next"],
    ["module m;\ntask run;\nendtask\n  // endmodule\n  HERE\nendmodule\n", "m"],
    ['import "DPI-C" function int f(int a);\nmodule m;\nendmodule\n// HERE\n', null],
    ["module m;\ncovergroup c with function sample(int x);\nendgroup\n  HERE\nendmodule\n", "m"],
    ['module m;\nendmodule\nexport "DPI-C" function f;\n// HERE\nmodule n;\nendmodule\n', null],
  ])("in Verilog is its module, task or function: %#", (text, name) => {
    expect(at("rtl/fifo.sv", text)).toBe(name);
  });
});
