using System.Diagnostics;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using Microsoft.Build.Locator;
using SymbolGate.CSharpContext;

var utf8 = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false);
using var stdin = new StreamReader(Console.OpenStandardInput(), utf8);
using var protocolOut = new StreamWriter(Console.OpenStandardOutput(), utf8) { AutoFlush = true };

// MSBuild may write diagnostics to the console. Keep stdout exclusively for the
// JSON protocol and let any incidental console output fall to stderr.
Console.SetOut(Console.Error);

if (args.Contains("--version", StringComparer.OrdinalIgnoreCase))
{
    protocolOut.WriteLine("CSharpContext 0.3.0");
    return 0;
}

try
{
    if (!MSBuildLocator.IsRegistered)
    {
        MSBuildLocator.RegisterDefaults();
    }
}
catch (Exception error)
{
    Console.Error.WriteLine($"csharp-context: MSBuild registration failed: {error.Message}");
    return 2;
}

var json = new JsonSerializerOptions
{
    PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
    PropertyNameCaseInsensitive = true,
    DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull,
    Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    WriteIndented = false,
};

using var analyzer = new CSharpAnalyzer();
string line;
while ((line = await stdin.ReadLineAsync()) is not null)
{
    if (string.IsNullOrWhiteSpace(line))
    {
        continue;
    }

    Request request;
    try
    {
        request = JsonSerializer.Deserialize<Request>(line, json);
    }
    catch (Exception error)
    {
        var bad = new Response
        {
            Id = 0,
            Ok = false,
            Error = $"invalid request JSON: {error.Message}",
        };
        await protocolOut.WriteLineAsync(JsonSerializer.Serialize(bad, json));
        continue;
    }

    if (request is null)
    {
        var bad = new Response { Id = 0, Ok = false, Error = "request was null" };
        await protocolOut.WriteLineAsync(JsonSerializer.Serialize(bad, json));
        continue;
    }

    var response = new Response { Id = request.Id, Ok = true };
    var elapsed = Stopwatch.StartNew();
    try
    {
        await analyzer.AnalyzeAsync(request, response, CancellationToken.None);
    }
    catch (Exception error)
    {
        response.Ok = false;
        response.Error = error.Message;
        Console.Error.WriteLine($"csharp-context: request {request.Id} failed: {error}");
    }
    response.ElapsedMs = elapsed.ElapsedMilliseconds;

    await protocolOut.WriteLineAsync(JsonSerializer.Serialize(response, json));
}

return 0;
