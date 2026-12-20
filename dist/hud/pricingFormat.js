"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.formatPriceNumber = formatPriceNumber;
exports.priceSourceLabel = priceSourceLabel;
exports.formatModelPriceShort = formatModelPriceShort;
function formatPriceNumber(value) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return '';
    if (value === 0)
        return '0';
    if (Number.isInteger(value))
        return String(value);
    return String(Number(value.toFixed(4)));
}
function priceSourceLabel(source) {
    switch (source) {
        case 'manual': return 'Manual';
        case 'provider_api':
        case 'api': return 'API';
        case 'models_dev': return 'models.dev';
        case 'official_web':
        case 'official_html':
        case 'official': return 'Official';
        case 'builtin': return 'Builtin';
        default: return 'No price';
    }
}
function formatModelPriceShort(model) {
    if (model.is_free)
        return ' (free)';
    const hasIn = typeof model.price_per_1m_in === 'number' && Number.isFinite(model.price_per_1m_in);
    const hasOut = typeof model.price_per_1m_out === 'number' && Number.isFinite(model.price_per_1m_out);
    if (!hasIn && !hasOut)
        return ' (no price)';
    if (model.price_currency === 'CNY' &&
        typeof model.price_raw_in === 'number' &&
        typeof model.price_raw_out === 'number') {
        return ` (¥${formatPriceNumber(model.price_raw_in)}/¥${formatPriceNumber(model.price_raw_out)})`;
    }
    const inTxt = hasIn ? formatPriceNumber(model.price_per_1m_in) : '-';
    const outTxt = hasOut ? formatPriceNumber(model.price_per_1m_out) : '-';
    return ` ($${inTxt}/$${outTxt})`;
}
//# sourceMappingURL=pricingFormat.js.map