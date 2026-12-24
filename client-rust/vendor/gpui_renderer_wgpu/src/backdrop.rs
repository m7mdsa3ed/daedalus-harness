//! Not in upstream: the blur behind a box. GPUI has no way to ask for one, so it is asked for with
//! something GPUI can say and nobody means: an inset shadow whose blur is negative. How far the
//! blur takes to reach its full strength is the shadow's downward offset; an upward one has it sharp
//! at the bottom and blurred towards the top.
//!
//! A frame that asks is drawn off screen, because the surface cannot be read everywhere (WebGL),
//! and shown at the end. A frame that does not is drawn as upstream draws it.

use gpui::{DevicePixels, Shadow, Size};

/// The blur works on a copy this many times smaller.
const SHRINK: f32 = 4.;
/// Past this many in one frame the rest are left sharp.
const MOST: usize = 8;
const SLOT: u64 = 256;

pub(crate) fn asked(shadow: &Shadow) -> bool {
    shadow.inset.as_bool() && shadow.blur_radius.0 < 0.
}

/// How many pixels it takes to be blurred in full. Below nothing, they are counted from the bottom up.
fn fade(shadow: &Shadow) -> f32 {
    let down = shadow.shape_bounds.origin.y.0 - shadow.bounds.origin.y.0;
    if down < 0. { down.min(-1.) } else { down.max(1.) }
}

#[repr(C)]
#[derive(Clone, Copy, bytemuck::Pod, bytemuck::Zeroable)]
struct Params {
    region: [f32; 4],
    viewport: [f32; 2],
    small: [f32; 2],
    extent: [f32; 2],
    sigma: f32,
    fade: f32,
}

struct Sheet {
    view: wgpu::TextureView,
    size: (u32, u32),
}

impl Sheet {
    fn new(device: &wgpu::Device, format: wgpu::TextureFormat, label: &str, size: (u32, u32)) -> Self {
        let texture = device.create_texture(&wgpu::TextureDescriptor {
            label: Some(label),
            size: wgpu::Extent3d {
                width: size.0,
                height: size.1,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
            texture_binding_view_dimension: None,
        });
        Self {
            view: texture.create_view(&wgpu::TextureViewDescriptor::default()),
            size,
        }
    }
}

struct Sheets {
    frame: Sheet,
    first: Sheet,
    second: Sheet,
    from_frame: wgpu::BindGroup,
    from_first: wgpu::BindGroup,
    from_second: wgpu::BindGroup,
}

pub(crate) struct Backdrop {
    format: wgpu::TextureFormat,
    layout: wgpu::BindGroupLayout,
    sampler: wgpu::Sampler,
    params: wgpu::Buffer,
    shrink: wgpu::RenderPipeline,
    across: wgpu::RenderPipeline,
    down: wgpu::RenderPipeline,
    lay: wgpu::RenderPipeline,
    show: wgpu::RenderPipeline,
    sheets: Option<Sheets>,
    used: usize,
}

impl Backdrop {
    pub(crate) fn new(
        device: &wgpu::Device,
        format: wgpu::TextureFormat,
        depth: wgpu::TextureFormat,
    ) -> Self {
        let layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("backdrop_layout"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: true,
                        min_binding_size: std::num::NonZeroU64::new(
                            std::mem::size_of::<Params>() as u64
                        ),
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 2,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
            ],
        });
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("backdrop_shaders"),
            source: wgpu::ShaderSource::Wgsl(include_str!("backdrop.wgsl").into()),
        });
        let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("backdrop_pipeline_layout"),
            bind_group_layouts: &[Some(&layout)],
            immediate_size: 0,
        });
        // The one that is laid in the frame shares its pass, and so its depth.
        let pipeline = |entry: &str, inside: bool| {
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(entry),
                layout: Some(&pipeline_layout),
                vertex: wgpu::VertexState {
                    module: &module,
                    entry_point: Some("vs_whole"),
                    buffers: &[],
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                },
                fragment: Some(wgpu::FragmentState {
                    module: &module,
                    entry_point: Some(entry),
                    targets: &[Some(wgpu::ColorTargetState {
                        format,
                        blend: inside.then_some(wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING),
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                }),
                primitive: wgpu::PrimitiveState::default(),
                depth_stencil: inside.then(|| wgpu::DepthStencilState {
                    format: depth,
                    depth_write_enabled: Some(false),
                    depth_compare: Some(wgpu::CompareFunction::Greater),
                    stencil: wgpu::StencilState::default(),
                    bias: wgpu::DepthBiasState::default(),
                }),
                multisample: wgpu::MultisampleState::default(),
                multiview_mask: None,
                cache: None,
            })
        };
        Self {
            format,
            shrink: pipeline("fs_shrink", false),
            across: pipeline("fs_across", false),
            down: pipeline("fs_down", false),
            lay: pipeline("fs_lay", true),
            show: pipeline("fs_show", false),
            sampler: device.create_sampler(&wgpu::SamplerDescriptor {
                label: Some("backdrop_sampler"),
                mag_filter: wgpu::FilterMode::Linear,
                min_filter: wgpu::FilterMode::Linear,
                ..Default::default()
            }),
            params: device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("backdrop_params"),
                size: SLOT * MOST as u64,
                usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            }),
            layout,
            sheets: None,
            used: 0,
        }
    }

    /// Before a frame that asks for one: somewhere to draw it.
    pub(crate) fn begin(&mut self, device: &wgpu::Device, size: Size<DevicePixels>) {
        self.used = 0;
        let size = (size.width.0 as u32, size.height.0 as u32);
        if self.sheets.as_ref().is_some_and(|s| s.frame.size == size) {
            return;
        }
        let small = (
            (size.0 as f32 / SHRINK).ceil() as u32 + 1,
            (size.1 as f32 / SHRINK).ceil() as u32 + 1,
        );
        let frame = Sheet::new(device, self.format, "backdrop_frame", size);
        let first = Sheet::new(device, self.format, "backdrop_first", small);
        let second = Sheet::new(device, self.format, "backdrop_second", small);
        let bind = |sheet: &Sheet| {
            device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("backdrop_bind_group"),
                layout: &self.layout,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                            buffer: &self.params,
                            offset: 0,
                            size: std::num::NonZeroU64::new(std::mem::size_of::<Params>() as u64),
                        }),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::TextureView(&sheet.view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 2,
                        resource: wgpu::BindingResource::Sampler(&self.sampler),
                    },
                ],
            })
        };
        self.sheets = Some(Sheets {
            from_frame: bind(&frame),
            from_first: bind(&first),
            from_second: bind(&second),
            frame,
            first,
            second,
        });
    }

    pub(crate) fn frame(&self) -> Option<wgpu::TextureView> {
        self.sheets.as_ref().map(|s| s.frame.view.clone())
    }

    /// Blur what the frame holds so far under this shadow. The slot it is kept in, for `lay`.
    pub(crate) fn blur(
        &mut self,
        queue: &wgpu::Queue,
        encoder: &mut wgpu::CommandEncoder,
        shadow: &Shadow,
    ) -> Option<Laid> {
        let sheets = self.sheets.as_ref()?;
        if self.used == MOST {
            return None;
        }
        let (width, height) = sheets.frame.size;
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
            return None;
        }
        let region = [
            left as f32,
            top as f32,
            (right - left) as f32,
            (bottom - top) as f32,
        ];
        let small = [(region[2] / SHRINK).ceil(), (region[3] / SHRINK).ceil()];
        let slot = (self.used as u64 * SLOT) as u32;
        self.used += 1;
        let params = Params {
            region,
            viewport: [width as f32, height as f32],
            small,
            extent: [sheets.first.size.0 as f32, sheets.first.size.1 as f32],
            sigma: -shadow.blur_radius.0 / 2. / SHRINK,
            fade: fade(shadow),
        };
        queue.write_buffer(&self.params, slot as u64, bytemuck::bytes_of(&params));
        for (label, target, pipeline, from) in [
            ("backdrop_shrink", &sheets.first, &self.shrink, &sheets.from_frame),
            ("backdrop_across", &sheets.second, &self.across, &sheets.from_first),
            ("backdrop_down", &sheets.first, &self.down, &sheets.from_second),
        ] {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some(label),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &target.view,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                        store: wgpu::StoreOp::Store,
                    },
                    depth_slice: None,
                })],
                ..Default::default()
            });
            pass.set_scissor_rect(0, 0, small[0] as u32, small[1] as u32);
            pass.set_pipeline(pipeline);
            pass.set_bind_group(0, from, &[slot]);
            pass.draw(0..3, 0..1);
        }
        Some(Laid {
            slot,
            scissor: [left, top, right - left, bottom - top],
        })
    }

    /// Lay it in the frame, in the pass that goes on after it.
    pub(crate) fn lay(&self, pass: &mut wgpu::RenderPass<'_>, laid: &Laid) {
        let Some(sheets) = &self.sheets else { return };
        let [x, y, width, height] = laid.scissor;
        pass.set_scissor_rect(x, y, width, height);
        pass.set_pipeline(&self.lay);
        pass.set_bind_group(0, &sheets.from_first, &[laid.slot]);
        pass.draw(0..3, 0..1);
        pass.set_scissor_rect(0, 0, sheets.frame.size.0, sheets.frame.size.1);
    }

    /// The finished frame, onto the surface.
    pub(crate) fn show(&self, encoder: &mut wgpu::CommandEncoder, target: &wgpu::TextureView) {
        let Some(sheets) = &self.sheets else { return };
        let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("backdrop_show"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: target,
                resolve_target: None,
                ops: wgpu::Operations {
                    load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                    store: wgpu::StoreOp::Store,
                },
                depth_slice: None,
            })],
            ..Default::default()
        });
        pass.set_pipeline(&self.show);
        pass.set_bind_group(0, &sheets.from_frame, &[0]);
        pass.draw(0..3, 0..1);
    }
}

pub(crate) struct Laid {
    slot: u32,
    scissor: [u32; 4],
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_shader_is_valid() {
        let module = naga::front::wgsl::parse_str(include_str!("backdrop.wgsl")).unwrap();
        naga::valid::Validator::new(
            naga::valid::ValidationFlags::all(),
            naga::valid::Capabilities::default(),
        )
        .validate(&module)
        .unwrap();
    }
}
