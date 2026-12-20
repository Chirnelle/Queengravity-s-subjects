export interface PriceTagModel {
    id?: string;
    is_free?: boolean;
    price_per_1m_in?: number;
    price_per_1m_out?: number;
    price_per_1m_cache_read?: number;
    price_currency?: string;
    price_raw_in?: number;
    price_raw_out?: number;
    price_source?: string;
}
export declare function formatPriceNumber(value: number | undefined): string;
export declare function priceSourceLabel(source: string | undefined): string;
export declare function formatModelPriceShort(model: PriceTagModel): string;
//# sourceMappingURL=pricingFormat.d.ts.map