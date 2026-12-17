// Loaded only by the extension's PDF parser and its local Worker.
// Chromium 140 lacks Map upsert methods and Math.sumPrecise. Avoid loading
// the entire legacy PDF.js runtime, including its old IE script injection.
function defineMissing(target, name, implementation) {
  if (typeof target[name] !== 'function') {
    Object.defineProperty(target, name, { value: implementation, configurable: true, writable: true })
  }
}

for (const prototype of [Map.prototype, WeakMap.prototype]) {
  defineMissing(prototype, 'getOrInsert', function (key, value) {
    if (this.has(key)) return this.get(key)
    this.set(key, value)
    return value
  })
  defineMissing(prototype, 'getOrInsertComputed', function (key, create) {
    if (this.has(key)) return this.get(key)
    const value = create(key)
    this.set(key, value)
    return value
  })
}

// Compensated summation for PDF.js font widths, offsets and byte counts.
defineMissing(Math, 'sumPrecise', function (values) {
  let sum = 0
  let correction = 0
  for (const value of values) {
    const next = sum + value
    correction += Math.abs(sum) >= Math.abs(value) ? (sum - next) + value : (value - next) + sum
    sum = next
  }
  return sum + correction
})

// Some Chromium-based browsers omit these APIs used by PDF.js messaging and URLs.
defineMissing(Promise, 'try', function (callback, ...args) {
  return new Promise(resolve => resolve(callback(...args)))
})
defineMissing(URL, 'parse', function (url, base) {
  try {
    return new URL(url, base)
  } catch {
    return null
  }
})
