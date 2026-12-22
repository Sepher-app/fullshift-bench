// A public-domain painting (Wikimedia Commons scans) as fine dots that touch, the way sepher.app draws it, held still.
// Hokusai, The Great Wave; van Gogh, The Starry Night; Seurat, La Grande Jatte; van Gogh, Almond Blossom.
const PAINTINGS = [['wave', 0.3, 0.5, 1.1], ['starry', 0.56, 0.45, 1.1], ['jatte', 0.5, 0.5, 1.25], ['almond', 0.5, 0.5, 1.1]]
const [name, fx, fy, lift] = PAINTINGS[Math.floor(Math.random() * PAINTINGS.length)]
const canvas = document.getElementById('art')
const image = new Image()
image.src = `paintings/${name}.jpg`

function draw() {
  const dpr = devicePixelRatio || 1
  const pitch = Math.max(3, Math.round((dpr >= 1.5 ? 2 : 3) * dpr))
  const w = Math.round(canvas.clientWidth * dpr)
  const h = Math.round(canvas.clientHeight * dpr)
  if (!w || !h) return
  const cols = Math.ceil(w / pitch)
  const rows = Math.ceil(h / pitch)
  const wide = image.naturalWidth / image.naturalHeight > cols / rows
  let sw = wide ? (image.naturalHeight * cols) / rows : image.naturalWidth
  let sh = wide ? image.naturalHeight : (image.naturalWidth * rows) / cols
  // A little closer in, so the edge of the scan never shows.
  sw /= 1.08
  sh /= 1.08
  let sx = Math.min(image.naturalWidth * 0.97 - sw, Math.max(image.naturalWidth * 0.03, fx * image.naturalWidth - sw / 2))
  let sy = Math.min(image.naturalHeight * 0.97 - sh, Math.max(image.naturalHeight * 0.03, fy * image.naturalHeight - sh / 2))
  // Halved step by step to one pixel a dot, so each dot is the average of the painting under it.
  let small = image
  do {
    const next = document.createElement('canvas')
    next.width = Math.max(cols, Math.round(sw / 2))
    next.height = Math.max(rows, Math.round(sh / 2))
    const g = next.getContext('2d')
    g.imageSmoothingQuality = 'high'
    g.drawImage(small, sx, sy, sw, sh, 0, 0, next.width, next.height)
    small = next
    sx = sy = 0
    sw = next.width
    sh = next.height
  } while (sw > cols || sh > rows)

  const corner = document.createElement('canvas')
  corner.width = corner.height = pitch
  const c = corner.getContext('2d')
  c.fillRect(0, 0, pitch, pitch)
  c.globalCompositeOperation = 'destination-out'
  c.arc(pitch / 2, pitch / 2, pitch / 2, 0, 7)
  c.fill()

  canvas.width = w
  canvas.height = h
  const g = canvas.getContext('2d')
  g.imageSmoothingEnabled = false
  g.filter = `brightness(${lift})`
  g.drawImage(small, 0, 0, cols * pitch, rows * pitch)
  g.filter = 'none'
  g.globalAlpha = 0.45
  g.fillStyle = g.createPattern(corner, 'repeat')
  g.fillRect(0, 0, w, h)
}

let wait
image.decode().then(() => new ResizeObserver(() => {
  clearTimeout(wait)
  wait = setTimeout(draw, canvas.width === 300 ? 0 : 150)
}).observe(canvas), () => canvas.remove())
