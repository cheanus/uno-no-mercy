<template>
  <div class="battle-pit" :style="{ '--mercy-intensity': mercyIntensity }">
    <!-- Layer 1: Background pattern (diagonal industrial hatching, very low opacity) -->
    <div class="pit-hatching" aria-hidden="true"></div>

    <!-- Layer 2: Felt table surface with top-down light + dark vignette -->
    <div class="pit-surface" aria-hidden="true"></div>

    <!-- Layer 3: Danger gradient bleeding from top-right, intensity scales with Mercy % -->
    <div class="pit-danger-gradient" aria-hidden="true"></div>

    <!-- Layer 5: Left vertical rail — industrial control panel. Direction, color,
         stack, and a TALL Mercy thermometer. Desktop only. -->
    <aside class="pit-rail" aria-label="Game state">
      <div ref="railDirectionRef" class="rail-cell rail-direction" :class="{ ccw: direction === -1 }" :title="direction === 1 ? 'Clockwise' : 'Counter-clockwise'">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16" aria-hidden="true">
          <polyline :points="directionIcon.polyline" />
          <path :d="directionIcon.path" />
        </svg>
        <span>{{ direction === 1 ? 'CW' : 'CCW' }}</span>
      </div>

      <div v-if="currentColor && currentColor !== 'wild'" class="rail-cell rail-color">
        <span class="color-dot" :class="`dot-${currentColor}`" aria-hidden="true"></span>
        <span>{{ currentColor.toUpperCase() }}</span>
      </div>

      <div v-if="drawStack && drawStack > 0" class="rail-cell rail-stack" :class="{ critical: drawStack >= 12 }">
        <span class="rail-cell-label">STACK</span>
        <span class="rail-cell-value">+<RollingNumber :value="drawStack" /></span>
      </div>

      <!-- Mercy thermometer — tall vertical bar, fills bottom→top toward 25 -->
      <div v-if="myCardCount !== undefined" class="rail-mercy" :class="mercyClass">
        <div class="mercy-track" role="progressbar" :aria-valuenow="myCardCount" aria-valuemin="0" aria-valuemax="25" aria-label="Mercy meter">
          <div class="mercy-fill" :style="{ height: mercyPct + '%' }"></div>
          <span class="mercy-tick mercy-tick-warn"></span>
          <span class="mercy-tick mercy-tick-crit"></span>
        </div>
        <div class="mercy-readout">
          <span class="mercy-num"><RollingNumber :value="myCardCount ?? 0" /></span>
          <span class="mercy-of">/25</span>
          <span class="mercy-label-text">MERCY</span>
        </div>
      </div>
    </aside>

    <!-- Layer 6: The play surface — asymmetric draw+discard pair with perspective -->
    <div class="pit-table" ref="pitTableRef">
      <!-- Roulette reveal tray (house rule): the victim's draws are face-up for
           the whole table while the spin resolves. -->
      <div v-if="rouletteReveal && rouletteReveal.length > 0" class="roulette-reveal" role="status" aria-label="Roulette reveal">
        <span class="reveal-title">ROULETTE</span>
        <div class="reveal-cards">
          <Card
            v-for="(c, i) in rouletteReveal"
            :key="c.id"
            :card="c"
            :size="revealCardSize"
            class="reveal-card"
            :class="{ 'reveal-last': i === rouletteReveal.length - 1 }"
          />
        </div>
      </div>
      <div
        class="station draw-station"
        role="button"
        tabindex="0"
        :aria-label="showDrawHint ? drawHintText : 'Draw a card'"
        @click="$emit('draw')"
        @keydown.enter.prevent="$emit('draw')"
        @keydown.space.prevent="$emit('draw')"
      >
        <slot name="draw-pile"></slot>
        <div class="action-hint" v-if="showDrawHint">
          {{ drawHintText }}
        </div>
      </div>

      <div
        class="station discard-station"
        :class="currentColor && currentColor !== 'wild' ? `discard-color-${currentColor}` : ''"
        ref="discardAreaRef"
      >
        <slot name="discard-pile"></slot>
      </div>

      <!-- Chain reveal: the last multi-play's full card list — the discard
           pile only ever shows the top card, so a 2-card chain and a 5-card
           chain looked identical. Transient (the view clears it after a beat). -->
      <div v-if="chainReveal && chainReveal.cards.length > 0" class="chain-reveal" aria-hidden="true">
        <span class="chain-reveal-title">×{{ chainReveal.cards.length }} {{ chainReveal.label }}</span>
        <div class="chain-reveal-cards">
          <Card
            v-for="c in chainReveal.cards"
            :key="c.id"
            :card="c"
            :size="chainCardSize"
            class="chain-reveal-card"
          />
        </div>
      </div>

      <!-- Draw-stack badge: the accumulated penalty total, right on the table
           where the stacking fight happens — the left rail's STACK cell is
           easy to miss mid-battle. -->
      <div
        v-if="drawStack && drawStack > 0"
        class="stack-badge"
        :class="{ critical: (drawStack ?? 0) >= 12 }"
        role="status"
        aria-label="Draw stack total"
      >
        +{{ drawStack }} DRAW STACK
      </div>
    </div>

    <!-- Mobile HUD: horizontal pill below the table (rail collapses on small screens) -->
    <div class="pit-hud-mobile" v-if="myCardCount !== undefined">
      <div class="hud-cell" ref="hudDirectionRef">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="12" height="12" aria-hidden="true">
          <polyline :points="directionIcon.polyline" />
          <path :d="directionIcon.path" />
        </svg>
        <span>{{ direction === 1 ? 'CW' : 'CCW' }}</span>
      </div>
      <div v-if="currentColor && currentColor !== 'wild'" class="hud-cell">
        <span class="color-dot" :class="`dot-${currentColor}`" aria-hidden="true"></span>
      </div>
      <div v-if="drawStack && drawStack > 0" class="hud-cell hud-stack-mobile" :class="{ critical: drawStack >= 12 }">+<RollingNumber :value="drawStack" /></div>
      <div class="hud-cell hud-mercy-mobile" :class="mercyClass">
        <span class="mobile-mercy-bar">
          <span class="mobile-mercy-fill" :style="{ width: mercyPct + '%' }"></span>
        </span>
        <span class="mobile-mercy-text"><RollingNumber :value="myCardCount ?? 0" />/25</span>
      </div>
    </div>

  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch } from 'vue'
import gsap from 'gsap'
import { useScreenSize } from '../../composables/useScreenSize'
import { sweepDirectionRing } from '../../composables/useGameFeel'
import type { Card as CardType } from '../../types/card'
import Card from './Card.vue'
import RollingNumber from './RollingNumber.vue'

const props = defineProps<{
  showDrawHint: boolean
  isMuted: boolean
  currentColor?: string
  direction?: number
  drawStack?: number
  myCardCount?: number
  /** House rule: the victim's roulette draws, face-up for the whole table. */
  rouletteReveal?: CardType[]
  /** The last multi-play's FULL card list (or a Discard All plus its same-color
   *  riders), shown briefly by the view — the discard pile only carries the
   *  top card. `label` names the batch: CHAIN for multi-plays, DISCARD for a
   *  discardAll dump. */
  chainReveal?: { cards: CardType[]; label: 'CHAIN' | 'DISCARD' } | null
}>()

const { isMobile } = useScreenSize()
const drawHintText = computed(() => (isMobile.value ? 'TAP TO DRAW' : 'CLICK TO DRAW'))

// Chain reveal cards: small enough that a 5-6 card chain still fits the pit.
const chainCardSize = computed(() =>
  isMobile.value ? { width: 36, height: 50 } : { width: 44, height: 62 },
)

// Roulette reveal cards: bigger than the old 40x56 so the whole table can
// read each face-up draw; slightly smaller on phones so a long spin still
// fits the pit width.
const revealCardSize = computed(() =>
  isMobile.value ? { width: 54, height: 76 } : { width: 64, height: 90 },
)

// Lucide refresh-cw / refresh-ccw glyphs. The arrow itself mirrors the
// direction of play — CCW isn't just a reversed spin animation, the
// arrowhead points the other way too. Mirrors the label's default: anything
// that isn't explicitly CW (lobby, house-rule CCW start) shows the CCW glyph.
const DIRECTION_ICON = {
  cw: { polyline: '23 4 23 10 17 10', path: 'M20.49 15a9 9 0 1 1-2.12-9.36L23 10' },
  ccw: { polyline: '1 4 1 10 7 10', path: 'M3.51 15a9 9 0 1 0 2.13-9.36L1 10' },
} as const
const directionIcon = computed(() => (props.direction === 1 ? DIRECTION_ICON.cw : DIRECTION_ICON.ccw))

const mercyPct = computed(() => {
  if (props.myCardCount === undefined) return 0
  return Math.min(100, (props.myCardCount / 25) * 100)
})

const mercyClass = computed(() => {
  const n = props.myCardCount ?? 0
  if (n >= 20) return 'critical'
  if (n >= 15) return 'warning'
  return ''
})

// Drives the danger-gradient bleed from top-right. 0 = none, 1 = max red.
const mercyIntensity = computed(() => {
  if (props.myCardCount === undefined) return 0
  return Math.min(1, props.myCardCount / 25)
})

defineEmits<{
  draw: []
  'toggle-sound': []
}>()

const discardAreaRef = ref<HTMLElement | null>(null)
const pitTableRef = ref<HTMLElement | null>(null)
const railDirectionRef = ref<HTMLElement | null>(null)
const hudDirectionRef = ref<HTMLElement | null>(null)

// Direction reversal payoff — comet ring sweeps the table in the new
// direction while the CW/CCW indicator flips in with its new value.
// flush: 'post' so the indicator already shows the new label when it flips.
watch(() => props.direction, (dir, prev) => {
  if (dir === undefined || prev === undefined || dir === prev) return
  if (pitTableRef.value) sweepDirectionRing(pitTableRef.value, dir as 1 | -1)
  for (const cell of [railDirectionRef.value, hudDirectionRef.value]) {
    if (!cell) continue
    gsap.fromTo(cell,
      { rotationX: -90, transformPerspective: 500 },
      { rotationX: 0, duration: 0.45, ease: 'back.out(1.8)', clearProps: 'transform' }
    )
  }
}, { flush: 'post' })

defineExpose({
  discardAreaRef,
})
</script>
