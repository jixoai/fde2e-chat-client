import iconUrl from '../../assets/brand/icon-64.png'

/**
 * fde2e 品牌标志（macOS 超椭圆液态玻璃 F 字标）：
 * 由 Vitro 设计渲染（src/assets/brand/FDE2E-Chat.icon / icon-1024.png），
 * 此处使用 64px PNG（24px 展示下 1x/2x 均清晰），className 控制显示尺寸。
 */
export const BrandMark = ({ className }: { className?: string }) => (
  <img
    className={className}
    src={iconUrl}
    alt=""
    aria-hidden="true"
    draggable={false}
    width={24}
    height={24}
  />
)
