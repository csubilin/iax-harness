import type { Context } from '@deepseek-ai/cordis'

/** The slot ids, named once: a typo in either is a registration that never shows. */
const MARK_SLOT = 'sidebar.brand.mark'
const NAME_SLOT = 'sidebar.brand.name'

/**
 * The platform's mark.
 *
 * `currentColor` is deliberately NOT used.  This is a brand colour rather than a
 * piece of the interface -- it says the same thing in light and in dark, which
 * is the point of a mark -- and the harness's two appearances both give it
 * enough contrast to read.
 *
 * Sized from the owner's share, like the harness's own brand occupant: the
 * sidebar decides how big the mark is and this does not argue.
 */
function IamBrandMark({ size }: { readonly size?: number }): JSX.Element {
  const edge = size ?? 24
  return (
    <svg
      width={edge}
      height={edge}
      viewBox="0 0 512 512"
      fill="none"
      aria-hidden="true"
      // The name slot beside this one carries the accessible text; a title here
      // would be read twice by a screen reader walking the two slots.
    >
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

/**
 * The product's name, as the sidebar draws it.
 *
 * Not translated, and not a key in any dictionary: it is a proper noun, it is
 * the same two words in every language the harness carries, and a translated
 * product name is how a product ends up with two of them.
 *
 * A `<span>` at the sidebar's own brand type size rather than an `<h1>` or a
 * styled div: the slot's owner decides the layout, and this supplies the words.
 */
function IamBrandName(): JSX.Element {
  return <span>IAX</span>
}

export const inject = ['slots']

export function apply(ctx: Context): void {
  // One `inject` around both registrations rather than two: the two slots are
  // one decision -- the mark and the name belong to the same brand -- and a
  // teardown that removed one and left the other would be half a wordmark.
  ctx.effect(() =>
    ctx.slots.inject(MARK_SLOT, function* () {
      yield ctx.slots.register({ name: MARK_SLOT }, IamBrandMark)
      yield ctx.slots.register({ name: NAME_SLOT }, IamBrandName)
    }),
  )
}
