//! Not in upstream: the blur behind a box. GPUI has no way to ask for one, so it is asked for with
//! something GPUI can say and nobody means: an inset shadow whose blur is negative. How far the
//! blur takes to reach its full strength is the shadow's downward offset; an upward one has it sharp
//! at the bottom and blurred towards the top. The other half of this is
//! `gpui_renderer_wgpu/src/backdrop.rs`; the two have to answer the same request the same way.

use anyhow::{Context, Result};
use gpui::Shadow;
use std::slice;
use windows::Win32::Graphics::{
    Direct3D::D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST,
    Direct3D11::*,
    Dxgi::Common::{DXGI_FORMAT, DXGI_SAMPLE_DESC},
};

use crate::directx_renderer::shader_resources::{ShaderModule, ShaderStage, shader_bytes};

/// The blur works on a copy this many times smaller.
const SHRINK: f32 = 4.;

pub(crate) fn asked(shadow: &Shadow) -> bool {
    shadow.inset.as_bool() && shadow.blur_radius.0 < 0.
}

/// How many pixels it takes to be blurred in full. Below nothing, they are counted from the bottom up.
fn fade(shadow: &Shadow) -> f32 {
    let down = shadow.shape_bounds.origin.y.0 - shadow.bounds.origin.y.0;
    if down < 0. { down.min(-1.) } else { down.max(1.) }
}

#[derive(Clone, Copy)]
#[repr(C)]
struct Params {
    region: [f32; 4],
    viewport: [f32; 2],
    small: [f32; 2],
    extent: [f32; 2],
    sigma: f32,
    fade: f32,
    step: u32,
    pad: [u32; 3],
}

struct Sheet {
    texture: ID3D11Texture2D,
    read: Option<ID3D11ShaderResourceView>,
    write: Option<ID3D11RenderTargetView>,
}

impl Sheet {
    fn new(device: &ID3D11Device, format: DXGI_FORMAT, width: u32, height: u32) -> Result<Self> {
        let desc = D3D11_TEXTURE2D_DESC {
            Width: width,
            Height: height,
            MipLevels: 1,
            ArraySize: 1,
            Format: format,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: (D3D11_BIND_SHADER_RESOURCE.0 | D3D11_BIND_RENDER_TARGET.0) as u32,
            CPUAccessFlags: 0,
            MiscFlags: 0,
        };
        let (mut texture, mut read, mut write) = (None, None, None);
        unsafe { device.CreateTexture2D(&desc, None, Some(&mut texture)) }?;
        let texture = texture.context("backdrop texture missing")?;
        unsafe { device.CreateShaderResourceView(&texture, None, Some(&mut read)) }?;
        unsafe { device.CreateRenderTargetView(&texture, None, Some(&mut write)) }?;
        Ok(Self {
            texture,
            read,
            write,
        })
    }
}

/// What the frame is being drawn with, to be put back after.
pub(crate) struct Frame<'a> {
    pub texture: &'a ID3D11Texture2D,
    pub view: &'a Option<ID3D11RenderTargetView>,
    pub depth: Option<&'a ID3D11DepthStencilView>,
    pub sampler: &'a Option<ID3D11SamplerState>,
    pub viewport: D3D11_VIEWPORT,
    pub at_depth: f32,
}

pub(crate) struct Backdrop {
    vertex: ID3D11VertexShader,
    fragment: ID3D11PixelShader,
    params: Option<ID3D11Buffer>,
    over: Option<ID3D11BlendState>,
    plain: Option<ID3D11BlendState>,
    behind: Option<ID3D11DepthStencilState>,
    anywhere: Option<ID3D11DepthStencilState>,
    size: (u32, u32),
    frame: Sheet,
    first: Sheet,
    second: Sheet,
}

impl Backdrop {
    pub(crate) fn new(
        device: &ID3D11Device,
        format: DXGI_FORMAT,
        width: u32,
        height: u32,
    ) -> Result<Self> {
        let small = |v: u32| (v as f32 / SHRINK).ceil() as u32 + 1;
        let (mut vertex, mut fragment, mut params) = (None, None, None);
        unsafe {
            device.CreateVertexShader(
                shader_bytes(ShaderModule::Backdrop, ShaderStage::Vertex)?,
                None,
                Some(&mut vertex),
            )?;
            device.CreatePixelShader(
                shader_bytes(ShaderModule::Backdrop, ShaderStage::Fragment)?,
                None,
                Some(&mut fragment),
            )?;
            device.CreateBuffer(
                &D3D11_BUFFER_DESC {
                    ByteWidth: std::mem::size_of::<Params>() as u32,
                    Usage: D3D11_USAGE_DYNAMIC,
                    BindFlags: D3D11_BIND_CONSTANT_BUFFER.0 as u32,
                    CPUAccessFlags: D3D11_CPU_ACCESS_WRITE.0 as u32,
                    MiscFlags: 0,
                    StructureByteStride: 0,
                },
                None,
                Some(&mut params),
            )?;
        }
        let blend = |on: bool| -> Result<Option<ID3D11BlendState>> {
            let mut desc = D3D11_BLEND_DESC::default();
            let target = &mut desc.RenderTarget[0];
            target.BlendEnable = on.into();
            target.BlendOp = D3D11_BLEND_OP_ADD;
            target.BlendOpAlpha = D3D11_BLEND_OP_ADD;
            target.SrcBlend = D3D11_BLEND_ONE;
            target.SrcBlendAlpha = D3D11_BLEND_ONE;
            let under = if on {
                D3D11_BLEND_INV_SRC_ALPHA
            } else {
                D3D11_BLEND_ZERO
            };
            target.DestBlend = under;
            target.DestBlendAlpha = under;
            target.RenderTargetWriteMask = D3D11_COLOR_WRITE_ENABLE_ALL.0 as u8;
            let mut state = None;
            unsafe { device.CreateBlendState(&desc, Some(&mut state)) }?;
            Ok(state)
        };
        let depth = |on: bool| -> Result<Option<ID3D11DepthStencilState>> {
            let desc = D3D11_DEPTH_STENCIL_DESC {
                DepthEnable: on.into(),
                DepthWriteMask: D3D11_DEPTH_WRITE_MASK_ZERO,
                DepthFunc: D3D11_COMPARISON_GREATER,
                ..Default::default()
            };
            let mut state = None;
            unsafe { device.CreateDepthStencilState(&desc, Some(&mut state)) }?;
            Ok(state)
        };
        Ok(Self {
            vertex: vertex.context("backdrop vertex shader missing")?,
            fragment: fragment.context("backdrop pixel shader missing")?,
            params,
            over: blend(true)?,
            plain: blend(false)?,
            behind: depth(true)?,
            anywhere: depth(false)?,
            size: (width, height),
            frame: Sheet::new(device, format, width, height)?,
            first: Sheet::new(device, format, small(width), small(height))?,
            second: Sheet::new(device, format, small(width), small(height))?,
        })
    }

    pub(crate) fn fits(&self, width: u32, height: u32) -> bool {
        self.size == (width, height)
    }

    /// Blur what the frame holds so far under this shadow, and lay it there.
    pub(crate) fn draw(
        &self,
        context: &ID3D11DeviceContext,
        frame: &Frame<'_>,
        shadow: &Shadow,
    ) -> Result<()> {
        let (width, height) = self.size;
        let edge = |v: f32, most: u32| v.round().clamp(0., most as f32) as u32;
        let (b, m) = (&shadow.bounds, &shadow.content_mask.bounds);
        let left = edge(b.origin.x.0.max(m.origin.x.0), width);
        let top = edge(b.origin.y.0, height);
        let right = edge(
            (b.origin.x.0 + b.size.width.0).min(m.origin.x.0 + m.size.width.0),
            width,
        );
        let bottom = edge(
            (b.origin.y.0 + b.size.height.0).min(m.origin.y.0 + m.size.height.0),
            height,
        );
        if right < left + 4 || bottom < top + 4 {
            return Ok(());
        }
        let region = [
            left as f32,
            top as f32,
            (right - left) as f32,
            (bottom - top) as f32,
        ];
        let small = [(region[2] / SHRINK).ceil(), (region[3] / SHRINK).ceil()];
        let extent = |v: u32| (v as f32 / SHRINK).ceil() + 1.;
        let mut params = Params {
            region,
            viewport: [width as f32, height as f32],
            small,
            extent: [extent(width), extent(height)],
            sigma: -shadow.blur_radius.0 / 2. / SHRINK,
            fade: fade(shadow),
            step: 0,
            pad: [0; 3],
        };
        let buffer = self.params.as_ref().context("backdrop params missing")?;
        let shrunk = D3D11_VIEWPORT {
            TopLeftX: 0.,
            TopLeftY: 0.,
            Width: small[0],
            Height: small[1],
            MinDepth: 0.,
            MaxDepth: 1.,
        };
        let laid = D3D11_VIEWPORT {
            TopLeftX: region[0],
            TopLeftY: region[1],
            Width: region[2],
            Height: region[3],
            MinDepth: frame.at_depth,
            MaxDepth: frame.at_depth,
        };
        let part = D3D11_BOX {
            left,
            top,
            front: 0,
            right,
            bottom,
            back: 1,
        };
        unsafe {
            context.CopySubresourceRegion(
                &self.frame.texture,
                0,
                left,
                top,
                0,
                frame.texture,
                0,
                Some(&part),
            );
            context.IASetPrimitiveTopology(D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
            context.VSSetShader(&self.vertex, None);
            context.PSSetShader(&self.fragment, None);
            context.PSSetConstantBuffers(2, Some(slice::from_ref(&self.params)));
            context.PSSetSamplers(0, Some(slice::from_ref(frame.sampler)));
        }
        let steps = [
            (&self.frame.read, &self.first.write),
            (&self.first.read, &self.second.write),
            (&self.second.read, &self.first.write),
            (&self.first.read, frame.view),
        ];
        for (step, (from, to)) in steps.into_iter().enumerate() {
            let last = step == 3;
            params.step = step as u32;
            unsafe {
                let mut held = D3D11_MAPPED_SUBRESOURCE::default();
                context.Map(buffer, 0, D3D11_MAP_WRITE_DISCARD, 0, Some(&mut held))?;
                std::ptr::copy_nonoverlapping(&params, held.pData as *mut Params, 1);
                context.Unmap(buffer, 0);
                // A texture cannot be read and written at once, so it is let go of first.
                context.PSSetShaderResources(0, Some(&[None]));
                context.OMSetRenderTargets(
                    Some(slice::from_ref(to)),
                    if last { frame.depth } else { None },
                );
                context.PSSetShaderResources(0, Some(slice::from_ref(from)));
                context.OMSetBlendState(
                    if last { &self.over } else { &self.plain }.as_ref(),
                    None,
                    0xFFFFFFFF,
                );
                context.OMSetDepthStencilState(
                    if last { &self.behind } else { &self.anywhere }.as_ref(),
                    0,
                );
                context.RSSetViewports(Some(slice::from_ref(if last { &laid } else { &shrunk })));
                context.Draw(3, 0);
            }
        }
        unsafe {
            context.PSSetShaderResources(0, Some(&[None]));
            context.RSSetViewports(Some(slice::from_ref(&frame.viewport)));
        }
        Ok(())
    }
}
