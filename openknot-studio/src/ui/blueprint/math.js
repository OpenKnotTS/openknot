export const V = (x = 0, y = 0, z = 0) => ({ x, y, z });

export const add = (a, b) => V(a.x + b.x, a.y + b.y, a.z + b.z);

export const sub = (a, b) => V(a.x - b.x, a.y - b.y, a.z - b.z);

export const mul = (a, k) => V(a.x * k, a.y * k, a.z * k);

export const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;

export const cross = (a, b) => V(a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x);

export const unit = (a) => mul(a, 1 / (Math.hypot(a.x, a.y, a.z) || 1));

export const mix = (a, b, t) => a + (b - a) * t;

export const mixV = (a, b, t) => V(mix(a.x, b.x, t), mix(a.y, b.y, t), mix(a.z, b.z, t));

export const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
