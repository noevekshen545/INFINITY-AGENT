// Создано агентом INFINITY-AGENT 2026-12-23T14:22:13.313Z
module.exports = {
  name: "square",
  description: "Возводит число в квадрат (x^2).",
  parameters: {
    type: "object",
    properties: {
      number: { type: "number", description: "Число, которое нужно возвести в квадрат" }
    },
    required: ["number"]
  },
  async execute(args) {
    const n = Number(args.number);
    if (!Number.isFinite(n)) {
      return { error: "Аргумент number должен быть числом" };
    }
    return { input: n, result: n * n, expression: `${n}^2 = ${n * n}` };
  }
};