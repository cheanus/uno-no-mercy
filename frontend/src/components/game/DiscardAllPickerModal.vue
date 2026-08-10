<template>
  <!-- Discard All picker (house rule): choose WHICH same-colored hand cards
       ride along with the Discard All. Any subset, or none. Forced decision —
       no Esc, no backdrop dismiss; the pick resolves the play. -->
  <Transition name="pick" appear>
    <div class="scrim" v-if="open">
      <div class="panel" ref="panelRef" role="dialog" aria-modal="true" aria-label="Discard All picker">
        <header class="head">
          <h2 class="title">DISCARD ALL</h2>
          <p class="subtitle">PICK WHICH {{ colorLabel }} CARDS RIDE ALONG</p>
        </header>

        <div class="cards">
          <button
            v-for="c in sameColorCards"
            :key="c.id"
            type="button"
            class="card-slot"
            :class="{ 'is-picked': picked.has(c.id) }"
            :aria-pressed="picked.has(c.id)"
            :aria-label="cardLabel(c) + (picked.has(c.id) ? ', picked' : ', not picked')"
            @click="toggle(c.id)"
          >
            <Card :card="c" :size="{ width: 96, height: 134 }" />
          </button>
          <p v-if="sameColorCards.length === 0" class="none">No same-colored cards in hand — the Discard All goes out alone.</p>
        </div>

        <footer class="actions">
          <button type="button" class="btn btn-ghost" :disabled="picked.size === 0" @click="confirm">DISCARD</button>
        </footer>
      </div>
    </div>
  </Transition>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import type { Card as CardType } from '../../types/card'
import Card from './Card.vue'

const props = defineProps<{
  open: boolean
  card: CardType | null
  sameColorCards: CardType[]
}>()

const emit = defineEmits<{
  (e: 'confirm', dumpIds: string[]): void
}>()

const picked = ref<Set<string>>(new Set())
const panelRef = ref<HTMLElement | null>(null)
const lastFocused = ref<HTMLElement | null>(null)

const colorLabel = computed(() => (props.card?.color ?? '').toUpperCase())

const cardLabel = (c: CardType) => {
  const color = c.color === 'wild' ? 'Wild' : c.color[0]!.toUpperCase() + c.color.slice(1)
  return `${color} ${c.type === 'number' ? String(c.value) : c.type}`
}

function toggle(id: string) {
  const next = new Set(picked.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  picked.value = next
}

function confirm() {
  emit('confirm', [...picked.value])
}

// Every open defaults to the full dump — un-pick to slim it down.
watch(
  () => props.open,
  (v) => {
    if (v) picked.value = new Set(props.sameColorCards.map(c => c.id))
  },
)

onMounted(() => {
  lastFocused.value = document.activeElement as HTMLElement | null
  panelRef.value?.querySelector('button')?.focus()
})

onUnmounted(() => {
  lastFocused.value?.focus?.()
})
</script>

<style scoped>
.scrim {
  position: absolute;
  inset: 0;
  z-index: 40;
  display: grid;
  place-items: center;
  background: rgba(2, 8, 14, 0.72);
}

.panel {
  width: min(92vw, 520px);
  border-radius: 1rem;
  padding: 1.25rem;
  background: linear-gradient(160deg, #10222e, #0a151d);
  border: 1px solid rgba(0, 243, 255, 0.25);
  box-shadow: 0 0 34px rgba(0, 243, 255, 0.18);
}

.head { margin-bottom: 1rem; }
.title {
  margin: 0;
  font-family: var(--font-display, 'Black Ops One'), sans-serif;
  font-size: 1.1rem;
  letter-spacing: 0.14em;
  color: var(--color-neon-blue, #2ad4ff);
}
.subtitle {
  margin: 0.3rem 0 0;
  font-size: 0.72rem;
  letter-spacing: 0.08em;
  color: rgba(255, 255, 255, 0.6);
}

.cards {
  display: flex;
  flex-wrap: wrap;
  gap: 0.6rem;
  max-height: 42vh;
  overflow-y: auto;
  padding: 0.25rem;
}
.card-slot {
  position: relative;
  border: 2px solid transparent;
  border-radius: 0.6rem;
  background: none;
  padding: 0;
  cursor: pointer;
  transition: transform 0.14s, border-color 0.14s, filter 0.14s;
}
.card-slot:hover { transform: translateY(-3px); }
.card-slot.is-picked {
  border-color: var(--color-neon-blue, #2ad4ff);
  box-shadow: 0 0 14px rgba(0, 243, 255, 0.45);
}
.none { color: rgba(255, 255, 255, 0.55); font-size: 0.8rem; }

.actions { margin-top: 1rem; display: flex; justify-content: flex-end; }
.btn {
  border: none;
  border-radius: 999px;
  padding: 0.6rem 1.6rem;
  font-family: var(--font-display, 'Black Ops One'), sans-serif;
  font-size: 0.8rem;
  letter-spacing: 0.1em;
  color: #04121a;
  background: var(--color-neon-blue, #2ad4ff);
  box-shadow: 0 0 18px rgba(0, 243, 255, 0.4);
  cursor: pointer;
  min-height: 44px;
}
.btn:disabled { opacity: 0.45; cursor: not-allowed; }
.btn-ghost {
  background: rgba(255, 255, 255, 0.08);
  color: #fff;
  border: 1px solid rgba(255, 255, 255, 0.25);
  box-shadow: none;
}

.pick-enter-active, .pick-leave-active { transition: opacity 0.18s, transform 0.2s; }
.pick-enter-from, .pick-leave-to { opacity: 0; transform: scale(0.94); }

@media (prefers-reduced-motion: reduce) {
  .pick-enter-active, .pick-leave-active { transition: none; }
}
</style>