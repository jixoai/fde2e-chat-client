/**
 * fde2e 品牌标志（c2-aperture-frame 主稿）：
 * 手写 6 矩形（4 框段 + 2 角块臂）nonzero 并集，viewBox 裁到字形域（256..768），
 * currentColor 继承 —— 跟随按钮/导航文字颜色。
 */
export const BrandMark = ({ className }: { className?: string }) => (
  <svg
    className={className}
    viewBox="256 256 512 512"
    fill="none"
    aria-hidden="true"
    focusable="false"
  >
    <path
      fill="currentColor"
      d="M256 256 H634 V306 H256 Z M718 484 H768 V768 H718 Z M256 256 H306 V768 H256 Z M256 718 H768 V768 H256 Z"
    />
    <path fill="currentColor" d="M662 256 H768 V306 H662 Z M718 256 H768 V456 H718 Z" />
  </svg>
)
