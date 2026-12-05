/**
 * The product mark, drawn in the sidebar's brand slot and by its official occupant.
 *
 * IT IS THE SAME MARK as the one `IAM/plugin/Brand` registers into
 * `sidebar.brand.mark`, path for path, and the two have to be changed together:
 * a profile with that plugin installed draws the occupant, every other profile
 * draws this. The paths mirror `apps/desktop/resources/icon.svg`, the artwork the
 * application icons and installer pages are rendered from.
 *
 * THE COLOUR IS FIXED, not `currentColor` like the fish, and the shape is
 * square rather than 23.16:17.04.  A mark is not a piece of the interface: it
 * says the same thing in light and in dark, which is what the brand colour is
 * for.  The sidebar reserves a 24px box either way (`.brandMark` and
 * `.railMark` are centred flex), so the square fits where the fish did.
 */

/** Props for the product mark. */
export interface IamBrandMarkProps {
  /** Edge in px (default 24; the artwork is square). */
  readonly size?: number | undefined
}

/**
 * Render the mark.
 * @param props.size - edge in px (default 24; the artwork is square).
 * @returns the mark svg (aria-hidden; the name slot beside it carries the words).
 */
export function IamBrandMark({ size = 24 }: IamBrandMarkProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 512 512" fill="none" aria-hidden="true">
      <g transform="translate(30.72 30.72) scale(0.88)">
        {/* The frame opens at the upper right: assistance, not enclosure. */}
        <path
          fill="none"
          stroke="#078FCB"
          strokeWidth="64"
          strokeLinejoin="miter"
          d="M315.4 82.2 256 48 58 162v188l198 114 198-114V162l-39.6-22.8"
        />
        {/* The insight spark sits at the centre of the work. */}
        <path fill="#078FCB" d="m256 144 24 88 88 24-88 24-24 88-24-88-88-24 88-24z" />
      </g>
    </svg>
  )
}
