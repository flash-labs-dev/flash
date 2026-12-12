#include "upload_processor.h"

#ifdef _WIN32
#include <algorithm>
#include <array>
#include <cstring>
#include <stdexcept>
#include <string>
#include <d3d11.h>
#include <d3dcompiler.h>
#include <mfapi.h>

using Microsoft::WRL::ComPtr;

namespace flash {
namespace {
void Check(HRESULT hr, const char* what) {
    if (FAILED(hr)) throw std::runtime_error(std::string(what) + " failed: " + std::to_string(static_cast<unsigned long>(hr)));
}

constexpr const char* kShader = R"(
cbuffer Params : register(b0) {
    float4 weights0;
    float4 weights1;
    float2 sourceSize;
    float2 outputSize;
};
Texture2D frame0 : register(t0);
Texture2D frame1 : register(t1);
Texture2D frame2 : register(t2);
Texture2D frame3 : register(t3);
Texture2D frame4 : register(t4);
Texture2D frame5 : register(t5);
Texture2D frame6 : register(t6);
Texture2D frame7 : register(t7);
SamplerState linearSampler : register(s0);
struct VertexOut { float4 pos : SV_Position; float2 uv : TEXCOORD0; };
VertexOut VS(uint id : SV_VertexID) {
    VertexOut o;
    o.uv = float2((id << 1) & 2, id & 2);
    o.pos = float4(o.uv * float2(2, -2) + float2(-1, 1), 0, 1);
    return o;
}
float4 temporal(float2 uv) {
    return frame0.Sample(linearSampler, uv) * weights0.x +
           frame1.Sample(linearSampler, uv) * weights0.y +
           frame2.Sample(linearSampler, uv) * weights0.z +
           frame3.Sample(linearSampler, uv) * weights0.w +
           frame4.Sample(linearSampler, uv) * weights1.x +
           frame5.Sample(linearSampler, uv) * weights1.y +
           frame6.Sample(linearSampler, uv) * weights1.z +
           frame7.Sample(linearSampler, uv) * weights1.w;
}
float4 PSProcess(VertexOut input) : SV_Target {
    float2 step = 1.0 / sourceSize;
    float4 center = temporal(input.uv);
    float4 around = (temporal(input.uv + float2(step.x, 0)) + temporal(input.uv - float2(step.x, 0)) +
                     temporal(input.uv + float2(0, step.y)) + temporal(input.uv - float2(0, step.y))) * 0.25;
    float3 bgr = saturate(center.rgb + (center.rgb - around.rgb) * 0.18);
    bgr = saturate((bgr - 0.5) * 1.05 + 0.5);
    bgr = saturate(bgr * 1.05);
    float luma = dot(bgr, float3(0.0722, 0.7152, 0.2126));
    return float4(saturate(luma + (bgr - luma) * 1.15), 1);
}
Texture2D processed : register(t0);
float cubic(float x) {
    x = abs(x);
    if (x < 1) return 1.5*x*x*x - 2.5*x*x + 1;
    if (x < 2) return -0.5*x*x*x + 2.5*x*x - 4*x + 2;
    return 0;
}
float4 PSScale(VertexOut input) : SV_Target {
    float fit = min(outputSize.x / sourceSize.x, outputSize.y / sourceSize.y);
    float2 display = sourceSize * fit;
    float2 canvasPixel = input.uv * outputSize - (outputSize - display) * 0.5;
    if (canvasPixel.x < 0 || canvasPixel.y < 0 || canvasPixel.x >= display.x || canvasPixel.y >= display.y)
        return float4(0, 0, 0, 1);
    float2 pixel = canvasPixel / fit - 0.5;
    float2 base = floor(pixel);
    float2 fractPart = pixel - base;
    float4 sum = 0;
    [unroll] for (int y = -1; y <= 2; ++y) {
        [unroll] for (int x = -1; x <= 2; ++x) {
            float2 coord = (base + float2(x, y) + 0.5) / sourceSize;
            sum += processed.Sample(linearSampler, coord) * cubic(x - fractPart.x) * cubic(y - fractPart.y);
        }
    }
    return float4(saturate(sum.rgb), 1);
}
)";

ComPtr<ID3DBlob> Compile(const char* entry, const char* target) {
    ComPtr<ID3DBlob> shader, errors;
    const HRESULT hr = D3DCompile(kShader, std::strlen(kShader), nullptr, nullptr, nullptr,
        entry, target, D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &shader, &errors);
    if (FAILED(hr)) throw std::runtime_error(errors ? static_cast<const char*>(errors->GetBufferPointer()) : "D3D shader compilation failed");
    return shader;
}
}

struct UploadProcessor::Impl {
    uint32_t width, height, outWidth, outHeight;
    ComPtr<ID3D11Device> device;
    ComPtr<ID3D11DeviceContext> context;
    ComPtr<ID3D11VertexShader> vertex;
    ComPtr<ID3D11PixelShader> process, scale;
    ComPtr<ID3D11SamplerState> sampler;
    ComPtr<ID3D11Buffer> constants;
    std::array<ComPtr<ID3D11Texture2D>, 8> inputs;
    std::array<ComPtr<ID3D11ShaderResourceView>, 8> inputViews;
    ComPtr<ID3D11Texture2D> intermediate, result, staging;
    ComPtr<ID3D11ShaderResourceView> intermediateView;
    ComPtr<ID3D11RenderTargetView> intermediateTarget, resultTarget;

    struct Params { float weights[8]; float source[2]; float output[2]; };

    ComPtr<ID3D11Texture2D> Texture(uint32_t w, uint32_t h, UINT bind, D3D11_USAGE usage = D3D11_USAGE_DEFAULT,
                                      UINT cpu = 0) {
        D3D11_TEXTURE2D_DESC desc{};
        desc.Width = w; desc.Height = h; desc.MipLevels = 1; desc.ArraySize = 1;
        desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM; desc.SampleDesc.Count = 1;
        desc.Usage = usage; desc.BindFlags = bind; desc.CPUAccessFlags = cpu;
        ComPtr<ID3D11Texture2D> texture;
        Check(device->CreateTexture2D(&desc, nullptr, &texture), "CreateTexture2D");
        return texture;
    }

    Impl(uint32_t w, uint32_t h, uint32_t ow, uint32_t oh)
        : width(w), height(h), outWidth(ow), outHeight(oh) {
        if (!w || !h || !ow || !oh) throw std::invalid_argument("invalid Upload Ready frame size");
        D3D_FEATURE_LEVEL level;
        Check(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr,
            D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION,
            &device, &level, &context), "D3D11CreateDevice");
        auto vs = Compile("VS", "vs_5_0");
        auto ps = Compile("PSProcess", "ps_5_0");
        auto scalePs = Compile("PSScale", "ps_5_0");
        Check(device->CreateVertexShader(vs->GetBufferPointer(), vs->GetBufferSize(), nullptr, &vertex), "CreateVertexShader");
        Check(device->CreatePixelShader(ps->GetBufferPointer(), ps->GetBufferSize(), nullptr, &process), "CreatePixelShader(process)");
        Check(device->CreatePixelShader(scalePs->GetBufferPointer(), scalePs->GetBufferSize(), nullptr, &scale), "CreatePixelShader(scale)");
        D3D11_SAMPLER_DESC samplerDesc{};
        samplerDesc.Filter = D3D11_FILTER_MIN_MAG_MIP_LINEAR;
        samplerDesc.AddressU = samplerDesc.AddressV = samplerDesc.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
        samplerDesc.MaxLOD = D3D11_FLOAT32_MAX;
        Check(device->CreateSamplerState(&samplerDesc, &sampler), "CreateSamplerState");
        D3D11_BUFFER_DESC bufferDesc{};
        bufferDesc.ByteWidth = sizeof(Params); bufferDesc.Usage = D3D11_USAGE_DEFAULT;
        bufferDesc.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
        Check(device->CreateBuffer(&bufferDesc, nullptr, &constants), "CreateBuffer");
        for (size_t i = 0; i < inputs.size(); ++i) {
            inputs[i] = Texture(w, h, D3D11_BIND_SHADER_RESOURCE);
            Check(device->CreateShaderResourceView(inputs[i].Get(), nullptr, &inputViews[i]), "CreateShaderResourceView(input)");
        }
        intermediate = Texture(w, h, D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE);
        result = Texture(ow, oh, D3D11_BIND_RENDER_TARGET);
        staging = Texture(ow, oh, 0, D3D11_USAGE_STAGING, D3D11_CPU_ACCESS_READ);
        Check(device->CreateRenderTargetView(intermediate.Get(), nullptr, &intermediateTarget), "CreateRenderTargetView(intermediate)");
        Check(device->CreateShaderResourceView(intermediate.Get(), nullptr, &intermediateView), "CreateShaderResourceView(intermediate)");
        Check(device->CreateRenderTargetView(result.Get(), nullptr, &resultTarget), "CreateRenderTargetView(result)");
    }

    ComPtr<IMFSample> Run(const std::vector<ComPtr<IMFSample>>& frames, const std::vector<float>& weights) {
        if (frames.empty() || frames.size() > 8 || frames.size() != weights.size())
            throw std::invalid_argument("invalid Upload Ready frame window");
        Params params{};
        params.source[0] = static_cast<float>(width); params.source[1] = static_cast<float>(height);
        params.output[0] = static_cast<float>(outWidth); params.output[1] = static_cast<float>(outHeight);
        for (size_t i = 0; i < frames.size(); ++i) {
            params.weights[i] = weights[i];
            ComPtr<IMFMediaBuffer> buffer;
            Check(frames[i]->ConvertToContiguousBuffer(&buffer), "ConvertToContiguousBuffer(video)");
            BYTE* pixels = nullptr; DWORD length = 0;
            Check(buffer->Lock(&pixels, nullptr, &length), "Lock(video)");
            if (length < width * height * 4) {
                buffer->Unlock(); throw std::runtime_error("decoded video frame is too small");
            }
            context->UpdateSubresource(inputs[i].Get(), 0, nullptr, pixels, width * 4, 0);
            buffer->Unlock();
        }
        context->UpdateSubresource(constants.Get(), 0, nullptr, &params, 0, 0);
        ID3D11ShaderResourceView* views[8]{};
        for (size_t i = 0; i < 8; ++i) views[i] = inputViews[i].Get();
        context->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        context->VSSetShader(vertex.Get(), nullptr, 0);
        context->PSSetConstantBuffers(0, 1, constants.GetAddressOf());
        context->PSSetSamplers(0, 1, sampler.GetAddressOf());
        D3D11_VIEWPORT viewport{0, 0, static_cast<float>(width), static_cast<float>(height), 0, 1};
        context->RSSetViewports(1, &viewport);
        context->OMSetRenderTargets(1, intermediateTarget.GetAddressOf(), nullptr);
        context->PSSetShaderResources(0, 8, views);
        context->PSSetShader(process.Get(), nullptr, 0);
        context->Draw(3, 0);
        ID3D11ShaderResourceView* empty[8]{};
        context->PSSetShaderResources(0, 8, empty);
        viewport.Width = static_cast<float>(outWidth); viewport.Height = static_cast<float>(outHeight);
        context->RSSetViewports(1, &viewport);
        context->OMSetRenderTargets(1, resultTarget.GetAddressOf(), nullptr);
        context->PSSetShaderResources(0, 1, intermediateView.GetAddressOf());
        context->PSSetShader(scale.Get(), nullptr, 0);
        context->Draw(3, 0);
        context->PSSetShaderResources(0, 8, empty);
        context->OMSetRenderTargets(0, nullptr, nullptr);
        context->CopyResource(staging.Get(), result.Get());
        D3D11_MAPPED_SUBRESOURCE mapped{};
        Check(context->Map(staging.Get(), 0, D3D11_MAP_READ, 0, &mapped), "Map(Upload Ready frame)");
        const DWORD bytes = outWidth * outHeight * 4;
        ComPtr<IMFMediaBuffer> buffer;
        const HRESULT create = MFCreateMemoryBuffer(bytes, &buffer);
        if (FAILED(create)) { context->Unmap(staging.Get(), 0); Check(create, "MFCreateMemoryBuffer(Upload Ready frame)"); }
        BYTE* target = nullptr;
        const HRESULT lock = buffer->Lock(&target, nullptr, nullptr);
        if (FAILED(lock)) { context->Unmap(staging.Get(), 0); Check(lock, "Lock(Upload Ready frame)"); }
        for (uint32_t y = 0; y < outHeight; ++y)
            std::memcpy(target + static_cast<size_t>(y) * outWidth * 4,
                static_cast<const BYTE*>(mapped.pData) + static_cast<size_t>(y) * mapped.RowPitch,
                static_cast<size_t>(outWidth) * 4);
        buffer->Unlock(); context->Unmap(staging.Get(), 0);
        Check(buffer->SetCurrentLength(bytes), "SetCurrentLength(Upload Ready frame)");
        ComPtr<IMFSample> sample;
        Check(MFCreateSample(&sample), "MFCreateSample(Upload Ready frame)");
        Check(sample->AddBuffer(buffer.Get()), "AddBuffer(Upload Ready frame)");
        return sample;
    }
};

UploadProcessor::UploadProcessor(uint32_t w, uint32_t h, uint32_t ow, uint32_t oh)
    : impl_(std::make_unique<Impl>(w, h, ow, oh)) {}
UploadProcessor::~UploadProcessor() = default;
ComPtr<IMFSample> UploadProcessor::Process(const std::vector<ComPtr<IMFSample>>& frames,
                                           const std::vector<float>& weights) {
    return impl_->Run(frames, weights);
}
} // namespace flash
#endif
