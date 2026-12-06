<template>
  <!-- Feather has no pin, so this is Lucide's "pin" (ISC), drawn in the
       same 24-unit grid and stroke as the card's other icons. -->
  <svg class="icon pin-icon" xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24"
       :fill="filled ? 'currentColor' : 'none'" stroke="currentColor" stroke-width="1.5"
       stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
    <line x1="12" y1="17" x2="12" y2="22"></line>
    <path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24Z"></path>
  </svg>
</template>

<script>
  export default {
    name: "PinIcon",
    props: { filled: { type: Boolean, default: false } }
  }
</script>
