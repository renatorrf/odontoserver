"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.splitBoleto = splitBoleto;
exports.calculateFinancialPosition = calculateFinancialPosition;
exports.calculateQuoteTotal = calculateQuoteTotal;
function toCents(value) {
    return Math.round(value * 100);
}
function fromCents(value) {
    return value / 100;
}
function splitBoleto(total, count, interestPercent) {
    const principal = toCents(total);
    if (!Number.isInteger(count) || count < 1 || principal < count)
        return null;
    const interest = Math.round(principal * interestPercent / 100);
    const base = Math.floor(principal / count);
    const fee = Math.floor(interest / count);
    return Array.from({ length: count }, (_, index) => {
        const last = index === count - 1;
        const part = last ? principal - base * index : base;
        const juros = last ? interest - fee * index : fee;
        return { valor: fromCents(part + juros), juros: fromCents(juros) };
    });
}
function calculateFinancialPosition(input) {
    const balanceInCents = Math.max(0, toCents(input.valor) + toCents(input.acrescimo)
        - toCents(input.desconto) - toCents(input.recebido));
    const status = balanceInCents === 0 ? 'pago'
        : toCents(input.recebido) > 0 || toCents(input.desconto) > 0 ? 'parcialmente_pago' : 'pendente';
    return { saldo: fromCents(balanceInCents), status };
}
function calculateQuoteTotal(items, globalDiscount = 0) {
    const bruto = items.reduce((sum, item) => sum + toCents(item.valor), 0);
    const cortesias = items.filter((item) => item.cortesia).reduce((sum, item) => sum + toCents(item.valor), 0);
    const descontosItens = items.filter((item) => !item.cortesia).reduce((sum, item) => sum + toCents(item.desconto ?? 0), 0);
    const liquido = Math.max(0, bruto - cortesias - descontosItens - toCents(globalDiscount));
    return { bruto: fromCents(bruto), cortesias: fromCents(cortesias),
        descontosItens: fromCents(descontosItens), liquido: fromCents(liquido) };
}
