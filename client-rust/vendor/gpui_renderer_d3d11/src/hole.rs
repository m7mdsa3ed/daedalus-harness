//! Not in upstream: where a native view shows, the frame is emptied, so that what is under the window's
//! picture is seen there. The Metal renderer does the same for macOS (`native_view_fragment`). What is
//! painted over the view is drawn after it. An opaque box over it is drawn before everything else, and is
//! kept by its depth.

use anyhow::{Context, Result};
use gpui::PaintNativeView;
use std::slice;
use windows::Win32::Graphics::{Direct3D::D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST, Direct3D11::*};

use crate::directx_renderer::shader_resources::{ShaderModule, ShaderStage, shader_bytes};

pub(crate) struct Hole {
    vertex: ID3D11VertexShader,
    fragment: ID3D11PixelShader,
    nothing: Option<ID3D11BlendState>,
    behind: Option<ID3D11DepthStencilState>,
}

impl Hole {
    pub(crate) fn new(device: &ID3D11Device) -> Result<Self> {
        let (mut vertex, mut fragment, mut nothing, mut behind) = (None, None, None, None);
        let mut blend = D3D11_BLEND_DESC::default();
        let target = &mut blend.RenderTarget[0];
        target.BlendEnable = true.into();
        target.BlendOp = D3D11_BLEND_OP_ADD;
        target.BlendOpAlpha = D3D11_BLEND_OP_ADD;
        target.SrcBlend = D3D11_BLEND_ZERO;
        target.SrcBlendAlpha = D3D11_BLEND_ZERO;
        target.DestBlend = D3D11_BLEND_ZERO;
        target.DestBlendAlpha = D3D11_BLEND_ZERO;
        target.RenderTargetWriteMask = D3D11_COLOR_WRITE_ENABLE_ALL.0 as u8;
        let depth = D3D11_DEPTH_STENCIL_DESC {
            DepthEnable: true.into(),
            DepthWriteMask: D3D11_DEPTH_WRITE_MASK_ZERO,
            DepthFunc: D3D11_COMPARISON_GREATER,
            ..Default::default()
        };
        unsafe {
            // The backdrop's shaders fill whatever viewport they are given, which is all that is
            // needed: the blend keeps nothing of the colour they come to.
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
            device.CreateBlendState(&blend, Some(&mut nothing))?;
            device.CreateDepthStencilState(&depth, Some(&mut behind))?;
        }
        Ok(Self {
            vertex: vertex.context("hole vertex shader missing")?,
            fragment: fragment.context("hole pixel shader missing")?,
            nothing,
            behind,
        })
    }

    pub(crate) fn cut(&self, context: &ID3D11DeviceContext, view: &PaintNativeView, at_depth: f32) {
        let seen = view.bounds.intersect(&view.content_mask.bounds);
        if seen.is_empty() {
            return;
        }
        let viewport = D3D11_VIEWPORT {
            TopLeftX: seen.origin.x.0,
            TopLeftY: seen.origin.y.0,
            Width: seen.size.width.0,
            Height: seen.size.height.0,
            MinDepth: at_depth,
            MaxDepth: at_depth,
        };
        unsafe {
            context.IASetPrimitiveTopology(D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
            context.VSSetShader(&self.vertex, None);
            context.PSSetShader(&self.fragment, None);
            context.OMSetBlendState(self.nothing.as_ref(), None, 0xFFFFFFFF);
            context.OMSetDepthStencilState(self.behind.as_ref(), 0);
            context.RSSetViewports(Some(slice::from_ref(&viewport)));
            context.Draw(3, 0);
        }
    }
}
