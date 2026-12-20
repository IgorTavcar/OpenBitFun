//! HDR displays. With HDR on, Windows composes the desktop in scRGB: linear light, FP16,
//! 1.0 = 80 nits, with SDR content's white at the display's "SDR content brightness".
//! Duplicating it as 8 bits without care looks washed out; instead it's duplicated as is and
//! turned into the SDR picture viewers see here: SDR white back to 1.0, then clamped (HDR
//! highlights brighter than that clip) and sRGB-encoded, on the GPU.

use anyhow::{Context, Result};
use std::time::{Duration, Instant};
use windows::Win32::Foundation::LUID;
use windows::Win32::Graphics::Direct3D::D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST;
use windows::Win32::Graphics::Direct3D::Fxc::D3DCompile;
use windows::Win32::Graphics::Direct3D11::{
    D3D11_BIND_CONSTANT_BUFFER, D3D11_BIND_RENDER_TARGET, D3D11_BUFFER_DESC,
    D3D11_TEXTURE2D_DESC, D3D11_USAGE_DEFAULT, D3D11_VIEWPORT, ID3D11Buffer, ID3D11Device, ID3D11DeviceContext,
    ID3D11PixelShader, ID3D11RenderTargetView, ID3D11ShaderResourceView, ID3D11Texture2D, ID3D11VertexShader,
};
use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC};
use windows::core::s;

/// scRGB's 1.0, in nits.
const SCRGB_NITS: f32 = 80.0;
/// SDR white when the display doesn't say (Windows' default is near this).
const DEFAULT_WHITE_NITS: f32 = 200.0;
/// How often the SDR content brightness is read again (it's a slider in Settings).
const REREAD: Duration = Duration::from_secs(2);

const SHADER: &str = r#"
Texture2D<float4> desktop : register(t0);
cbuffer Light : register(b0) { float scale; float3 unused; };

float4 vs(uint id : SV_VertexID) : SV_Position {
    // One triangle covering the picture.
    float2 uv = float2((id << 1) & 2, id & 2);
    return float4(uv * float2(2, -2) + float2(-1, 1), 0, 1);
}

float4 ps(float4 pos : SV_Position) : SV_Target {
    float3 c = saturate(desktop.Load(int3(pos.xy, 0)).rgb * scale);
    float3 low = c * 12.92;
    float3 high = 1.055 * pow(c, 1.0 / 2.4) - 0.055;
    return float4(c <= 0.0031308 ? low : high, 1);
}
"#;

/// Turns a display's scRGB desktop into 8-bit sRGB (BGRA).
pub struct ToneMap {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    vs: ID3D11VertexShader,
    ps: ID3D11PixelShader,
    light: ID3D11Buffer,
    out: Option<(ID3D11Texture2D, ID3D11RenderTargetView, (u32, u32))>,
    /// The display, by its GDI name (\\.\DISPLAY1), and its SDR white in nits.
    display: String,
    white: f32,
    read_at: Instant,
}

fn compile(entry: windows::core::PCSTR, target: windows::core::PCSTR) -> Result<Vec<u8>> {
    let (mut code, mut errors) = (None, None);
    // SAFETY: the source is a valid buffer of that length; out-parameters are ours.
    let result = unsafe {
        D3DCompile(SHADER.as_ptr().cast(), SHADER.len(), s!("hdr"), None, None, entry, target, 0, 0, &mut code, Some(&mut errors))
    };
    if let Err(e) = result {
        let msg = errors
            .map(|b| unsafe { String::from_utf8_lossy(std::slice::from_raw_parts(b.GetBufferPointer() as *const u8, b.GetBufferSize())).into_owned() })
            .unwrap_or_default();
        anyhow::bail!("compiling the HDR shader: {e} {msg}");
    }
    let code = code.context("no shader")?;
    // SAFETY: the blob holds GetBufferSize bytes.
    Ok(unsafe { std::slice::from_raw_parts(code.GetBufferPointer() as *const u8, code.GetBufferSize()) }.to_vec())
}

impl ToneMap {
    pub fn new(device: &ID3D11Device, context: &ID3D11DeviceContext, name: &str) -> Result<Self> {
        let (vs_code, ps_code) = (compile(s!("vs"), s!("vs_4_0"))?, compile(s!("ps"), s!("ps_4_0"))?);
        let (mut vs, mut ps, mut light) = (None, None, None);
        // SAFETY: plain COM calls with valid bytecode and descriptions.
        unsafe {
            device.CreateVertexShader(&vs_code, None, Some(&mut vs))?;
            device.CreatePixelShader(&ps_code, None, Some(&mut ps))?;
            let desc = D3D11_BUFFER_DESC {
                ByteWidth: 16,
                Usage: D3D11_USAGE_DEFAULT,
                BindFlags: D3D11_BIND_CONSTANT_BUFFER.0 as u32,
                ..Default::default()
            };
            device.CreateBuffer(&desc, None, Some(&mut light))?;
        }
        let white = sdr_white_nits(name).unwrap_or(DEFAULT_WHITE_NITS);
        tracing::info!("{name}: HDR, SDR white at {white} nits");
        Ok(Self {
            device: device.clone(),
            context: context.clone(),
            vs: vs.context("no vertex shader")?,
            ps: ps.context("no pixel shader")?,
            light: light.context("no buffer")?,
            out: None,
            display: name.to_string(),
            white,
            read_at: Instant::now(),
        })
    }

    /// The SDR picture of `desktop` (an FP16 scRGB texture), the same size, in BGRA.
    pub fn run(&mut self, desktop: &ID3D11Texture2D) -> Result<ID3D11Texture2D> {
        if self.read_at.elapsed() > REREAD {
            self.read_at = Instant::now();
            if let Some(white) = sdr_white_nits(&self.display)
                && white != self.white
            {
                tracing::info!("{}: SDR white now at {white} nits", self.display);
                self.white = white;
            }
        }
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        // SAFETY: desc is a plain out-parameter.
        unsafe { desktop.GetDesc(&mut desc) };
        let size = (desc.Width, desc.Height);
        if self.out.as_ref().is_none_or(|o| o.2 != size) {
            let out_desc = D3D11_TEXTURE2D_DESC {
                Width: size.0,
                Height: size.1,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                Usage: D3D11_USAGE_DEFAULT,
                BindFlags: D3D11_BIND_RENDER_TARGET.0 as u32,
                ..Default::default()
            };
            let (mut texture, mut target) = (None, None);
            // SAFETY: a valid description; the view is of that texture.
            unsafe {
                self.device.CreateTexture2D(&out_desc, None, Some(&mut texture))?;
                let texture = texture.as_ref().context("no texture")?;
                self.device.CreateRenderTargetView(texture, None, Some(&mut target))?;
            }
            self.out = Some((texture.context("no texture")?, target.context("no view")?, size));
        }
        let (texture, target, _) = self.out.as_ref().unwrap();
        let mut view: Option<ID3D11ShaderResourceView> = None;
        let light = [SCRGB_NITS / self.white, 0.0, 0.0, 0.0];
        // SAFETY: COM calls on resources we hold; everything bound is unbound after drawing.
        unsafe {
            self.device.CreateShaderResourceView(desktop, None, Some(&mut view))?;
            let c = &self.context;
            c.UpdateSubresource(&self.light, 0, None, light.as_ptr().cast(), 0, 0);
            c.IASetInputLayout(None);
            c.IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
            c.VSSetShader(&self.vs, None);
            c.PSSetShader(&self.ps, None);
            c.PSSetShaderResources(0, Some(&[view]));
            c.PSSetConstantBuffers(0, Some(&[Some(self.light.clone())]));
            c.OMSetRenderTargets(Some(&[Some(target.clone())]), None);
            c.RSSetViewports(Some(&[D3D11_VIEWPORT { Width: size.0 as f32, Height: size.1 as f32, MaxDepth: 1.0, ..Default::default() }]));
            c.Draw(3, 0);
            c.PSSetShaderResources(0, Some(&[None]));
            c.OMSetRenderTargets(None, None);
        }
        Ok(texture.clone())
    }
}

/// The display's SDR content brightness, in nits (Settings → Display → HDR).
pub fn sdr_white_nits(display: &str) -> Option<f32> {
    use windows::Win32::Devices::Display::{
        DISPLAYCONFIG_DEVICE_INFO_GET_SDR_WHITE_LEVEL, DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME,
        DISPLAYCONFIG_DEVICE_INFO_HEADER, DISPLAYCONFIG_DEVICE_INFO_TYPE, DISPLAYCONFIG_MODE_INFO, DISPLAYCONFIG_PATH_INFO,
        DISPLAYCONFIG_SDR_WHITE_LEVEL, DISPLAYCONFIG_SOURCE_DEVICE_NAME, DisplayConfigGetDeviceInfo,
        GetDisplayConfigBufferSizes, QDC_ONLY_ACTIVE_PATHS, QueryDisplayConfig,
    };
    fn header<T>(kind: DISPLAYCONFIG_DEVICE_INFO_TYPE, adapter: LUID, id: u32) -> DISPLAYCONFIG_DEVICE_INFO_HEADER {
        DISPLAYCONFIG_DEVICE_INFO_HEADER { r#type: kind, size: std::mem::size_of::<T>() as u32, adapterId: adapter, id }
    }
    let (mut paths, mut modes) = (0u32, 0u32);
    // SAFETY: out-parameters and buffers of the sizes asked for.
    unsafe {
        GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &mut paths, &mut modes).ok().ok()?;
        let mut path_list = vec![DISPLAYCONFIG_PATH_INFO::default(); paths as usize];
        let mut mode_list = vec![DISPLAYCONFIG_MODE_INFO::default(); modes as usize];
        QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, &mut paths, path_list.as_mut_ptr(), &mut modes, mode_list.as_mut_ptr(), None)
            .ok()
            .ok()?;
        for path in &path_list[..paths as usize] {
            let mut source = DISPLAYCONFIG_SOURCE_DEVICE_NAME {
                header: header::<DISPLAYCONFIG_SOURCE_DEVICE_NAME>(
                    DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME,
                    path.sourceInfo.adapterId,
                    path.sourceInfo.id,
                ),
                ..Default::default()
            };
            if DisplayConfigGetDeviceInfo(&mut source.header) != 0 {
                continue;
            }
            let name = &source.viewGdiDeviceName;
            let name = String::from_utf16_lossy(&name[..name.iter().position(|&c| c == 0).unwrap_or(name.len())]);
            if !name.eq_ignore_ascii_case(display) {
                continue;
            }
            let mut white = DISPLAYCONFIG_SDR_WHITE_LEVEL {
                header: header::<DISPLAYCONFIG_SDR_WHITE_LEVEL>(
                    DISPLAYCONFIG_DEVICE_INFO_GET_SDR_WHITE_LEVEL,
                    path.targetInfo.adapterId,
                    path.targetInfo.id,
                ),
                SDRWhiteLevel: 0,
            };
            if DisplayConfigGetDeviceInfo(&mut white.header) != 0 || white.SDRWhiteLevel == 0 {
                return None;
            }
            // In thousandths of scRGB's 1.0.
            return Some(white.SDRWhiteLevel as f32 / 1000.0 * SCRGB_NITS);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::Foundation::HMODULE;
    use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_WARP;
    use windows::Win32::Graphics::Direct3D11::{
        D3D11_BIND_SHADER_RESOURCE, D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAP_READ, D3D11_MAPPED_SUBRESOURCE,
        D3D11_SDK_VERSION, D3D11_SUBRESOURCE_DATA, D3D11_USAGE_STAGING, D3D11CreateDevice,
    };
    use windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_R16G16B16A16_FLOAT;

    fn half(v: f32) -> u16 {
        // Enough for the values below: normal halves, no rounding.
        if v == 0.0 {
            return 0;
        }
        let bits = v.to_bits();
        let sign = ((bits >> 16) & 0x8000) as u16;
        let exp = ((bits >> 23) & 0xff) as i32 - 127 + 15;
        let mant = ((bits >> 13) & 0x3ff) as u16;
        sign | ((exp as u16) << 10) | mant
    }

    /// scRGB pixels in, BGRA out, on the software rasterizer (no display needed).
    #[test]
    fn scrgb_becomes_srgb_with_sdr_white_at_one() {
        let (mut device, mut context) = (None, None);
        unsafe {
            D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE_WARP,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )
            .unwrap();
        }
        let (device, context): (ID3D11Device, ID3D11DeviceContext) = (device.unwrap(), context.unwrap());
        let mut map = ToneMap::new(&device, &context, "no such display").unwrap();
        map.white = 240.0; // SDR white = 3.0 in scRGB
        // SDR white, SDR mid grey (sRGB 0.5 = linear 0.214), an HDR highlight, a colour
        // outside sRGB (negative red).
        let pixels: [[f32; 4]; 4] = [[3.0, 3.0, 3.0, 1.0], [0.642, 0.642, 0.642, 1.0], [12.0, 6.0, 0.0, 1.0], [-0.5, 1.5, 0.0, 1.0]];
        let data: Vec<u16> = pixels.iter().flatten().map(|&v| half(v)).collect();
        let desc = D3D11_TEXTURE2D_DESC {
            Width: 4,
            Height: 1,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_R16G16B16A16_FLOAT,
            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: D3D11_BIND_SHADER_RESOURCE.0 as u32,
            ..Default::default()
        };
        let init = D3D11_SUBRESOURCE_DATA { pSysMem: data.as_ptr().cast(), SysMemPitch: 4 * 8, SysMemSlicePitch: 0 };
        let mut desktop = None;
        unsafe { device.CreateTexture2D(&desc, Some(&init), Some(&mut desktop)).unwrap() };
        let out = map.run(desktop.as_ref().unwrap()).unwrap();
        let read = D3D11_TEXTURE2D_DESC {
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            Usage: D3D11_USAGE_STAGING,
            BindFlags: 0,
            CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
            ..desc
        };
        let mut staging = None;
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        let got = unsafe {
            device.CreateTexture2D(&read, None, Some(&mut staging)).unwrap();
            let staging = staging.unwrap();
            context.CopyResource(&staging, &out);
            context.Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped)).unwrap();
            let got = std::slice::from_raw_parts(mapped.pData as *const u8, 16).to_vec();
            context.Unmap(&staging, 0);
            got
        };
        // BGRA.
        assert_eq!(&got[0..4], &[255, 255, 255, 255], "SDR white stays white");
        for &c in &got[4..7] {
            assert!((126..=129).contains(&c), "mid grey stays mid grey: {got:?}");
        }
        assert_eq!(&got[8..12], &[0, 255, 255, 255], "highlights clip");
        assert_eq!((got[14], got[12]), (0, 0), "no negative light: {got:?}");
    }
}
