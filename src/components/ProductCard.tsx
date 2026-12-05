import React from 'react';
import { Heart, ShoppingCart } from 'lucide-react';
import { Product } from '../types';
import { discountedPrice, formatNgn } from '../lib/format';
import { SafeImage } from './SafeImage';

interface ProductCardProps {
  product: Product;
  isWishlisted: boolean;
  onSelect: (product: Product) => void;
  onQuickAdd: (product: Product) => void;
  onBuyNow?: (product: Product) => void;
  onToggleWishlist: (productId: string) => void;
  onStartSavings: (product: Product) => void;
}

export const ProductCard: React.FC<ProductCardProps> = ({
  product,
  isWishlisted,
  onSelect,
  onQuickAdd,
  onBuyNow,
  onToggleWishlist,
  onStartSavings,
}) => {
  const finalPrice = discountedPrice(product.priceNgn, product.discountPercent);
  const hasDiscount = product.discountPercent > 0;
  const inStock = product.stock > 0;

  return (
    <article className="group flex h-full min-w-0 flex-col overflow-hidden rounded-lg border border-slate-200 bg-white transition-shadow duration-200 hover:border-blue-300 hover:shadow-sm">
      <button
        type="button"
        onClick={() => onSelect(product)}
        className="relative flex aspect-square w-full items-center justify-center overflow-hidden bg-slate-50 p-2 focus-visible:outline-2 focus-visible:outline-blue-600"
        aria-label={`View ${product.name}`}
      >
        <SafeImage
          src={product.images?.[0]}
          alt={product.name}
          fallbackTitle={product.name}
          className="h-full w-full object-contain transition-transform duration-300 group-hover:scale-[1.03]"
        />
      </button>
      <div className="min-w-0 px-2.5 py-2">
        <button
          type="button"
          onClick={() => onSelect(product)}
          className="block w-full text-left text-xs sm:text-sm font-medium leading-snug text-slate-800 line-clamp-2 hover:text-blue-700"
        >
          {product.name}
        </button>
        <div className="mt-1.5 flex flex-wrap items-baseline gap-1.5">
          <span className="font-mono text-sm sm:text-base font-bold text-slate-950 tabular-nums">
            {formatNgn(finalPrice)}
          </span>
          {hasDiscount && (
            <span className="font-mono text-[10px] text-slate-400 line-through tabular-nums">
              {formatNgn(product.priceNgn)}
            </span>
          )}
        </div>
      </div>
    </article>
  );
};
