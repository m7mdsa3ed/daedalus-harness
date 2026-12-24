// What stands behind a box, blurred: not at all along its top edge, and more and more below it,
// slowly at first so nobody can say where it begins. With a negative fade it is the bottom edge that
// is sharp.

struct Params {
    region: vec4<f32>,
    viewport: vec2<f32>,
    // The part of the small texture this region uses, and how large that texture is.
    small: vec2<f32>,
    extent: vec2<f32>,
    // In texels of the small texture.
    sigma: f32,
    // How many pixels it takes to be blurred in full.
    fade: f32,
}

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var source: texture_2d<f32>;
@group(0) @binding(2) var linear: sampler;

@vertex
fn vs_whole(@builtin(vertex_index) n: u32) -> @builtin(position) vec4<f32> {
    let corner = vec2<f32>(f32(n & 1u) * 4.0 - 1.0, f32(n >> 1u) * 4.0 - 1.0);
    return vec4<f32>(corner, 0.5, 1.0);
}

@fragment
fn fs_shrink(@builtin(position) at: vec4<f32>) -> @location(0) vec4<f32> {
    let pixel = params.region.xy + at.xy / params.small * params.region.zw;
    let low = params.region.xy + vec2<f32>(1.0);
    let high = params.region.xy + params.region.zw - vec2<f32>(1.0);
    var sum = vec4<f32>(0.0);
    for (var n = 0; n < 4; n++) {
        let off = vec2<f32>(f32(n & 1) * 2.0 - 1.0, f32(n >> 1u) * 2.0 - 1.0);
        sum += textureSampleLevel(source, linear, clamp(pixel + off, low, high) / params.viewport, 0.0);
    }
    return sum / 4.0;
}

// How far this pixel of the region is from its sharp edge, against the length of the fade.
fn away(y: f32) -> f32 {
    return select(y, params.region.w - y, params.fade < 0.0) / abs(params.fade);
}

fn down(y: f32) -> f32 {
    let t = clamp(away(y / params.small.y * params.region.w), 0.0, 1.0);
    return t * (0.5 + 0.5 * t);
}

fn spread(at: vec2<f32>, along: vec2<f32>) -> vec4<f32> {
    let sigma = params.sigma * down(at.y);
    let stride = along * max(sigma, 0.001) * 0.3125;
    var sum = vec4<f32>(0.0);
    var all = 0.0;
    for (var n = -8; n <= 8; n++) {
        let far = f32(n) * 0.3125;
        let weight = exp(-0.5 * far * far);
        let texel = clamp(at + stride * f32(n), vec2<f32>(0.5), params.small - vec2<f32>(0.5));
        sum += textureSampleLevel(source, linear, texel / params.extent, 0.0) * weight;
        all += weight;
    }
    return sum / all;
}

@fragment
fn fs_across(@builtin(position) at: vec4<f32>) -> @location(0) vec4<f32> {
    return spread(at.xy, vec2<f32>(1.0, 0.0));
}

@fragment
fn fs_down(@builtin(position) at: vec4<f32>) -> @location(0) vec4<f32> {
    return spread(at.xy, vec2<f32>(0.0, 1.0));
}

@fragment
fn fs_lay(@builtin(position) at: vec4<f32>) -> @location(0) vec4<f32> {
    let part = (at.xy - params.region.xy) / params.region.zw;
    let texel = clamp(part * params.small, vec2<f32>(0.5), params.small - vec2<f32>(0.5));
    let seen = smoothstep(0.0, 0.18, away(at.y - params.region.y));
    return textureSampleLevel(source, linear, texel / params.extent, 0.0) * seen;
}

@fragment
fn fs_show(@builtin(position) at: vec4<f32>) -> @location(0) vec4<f32> {
    return textureLoad(source, vec2<i32>(at.xy), 0);
}
