using CUE4Parse.Encryption.Aes;
using CUE4Parse.FileProvider;
using CUE4Parse.MappingsProvider.Usmap;
using CUE4Parse.UE4.Assets.Objects;
using CUE4Parse.UE4.Assets.Exports.Component.StaticMesh;
using CUE4Parse.UE4.Objects.Core.Math;
using CUE4Parse.UE4.Objects.Core.Misc;
using CUE4Parse.UE4.Objects.PhysicsEngine;
using CUE4Parse.UE4.Objects.UObject;
using CUE4Parse.UE4.Versions;
using System.Diagnostics;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

// Same internal level names as geometry/Extractor. Lotus stays the default so older commands still work.
var codes = new Dictionary<string, string> { ["Bind"] = "Duality", ["Lotus"] = "Jam", ["Abyss"] = "Infinity", ["Summit"] = "Plummet" };
if (args.Length is < 2 or > 3 || (args.Length == 3 && !codes.ContainsKey(args[2])) ||
    Environment.GetEnvironmentVariable("VALORANT_ARCHIVE_KEY") is not { Length: > 0 } key)
{
    Console.Error.WriteLine("Usage: LotusCollision <Paks directory> <usmap> [Bind|Lotus|Abyss|Summit]; set VALORANT_ARCHIVE_KEY to a locally supplied key.");
    return 2;
}
var mapName = args.Length == 3 ? args[2] : "Lotus";
var code = codes[mapName];

void CheckIdle()
{
    if (Process.GetProcesses().Any(p => p.ProcessName.StartsWith("VALORANT", StringComparison.OrdinalIgnoreCase)))
        throw new InvalidOperationException("Archive reads require VALORANT to be closed.");
    var marker = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".t3", "scratch", "PLAYER-ACTIVE");
    if (File.Exists(marker) && DateTime.UtcNow - File.GetLastWriteTimeUtc(marker) < TimeSpan.FromHours(3))
        throw new InvalidOperationException("PLAYER-ACTIVE is fresh; retry later.");
}

CheckIdle();
var build = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(string.Join("\n",
    Directory.GetFiles(args[0], "*.utoc").Order(StringComparer.Ordinal).Select(path =>
    {
        var info = new FileInfo(path);
        return $"{info.Name}:{info.Length}:{info.LastWriteTimeUtc.Ticks}";
    })))));
var dataRoot = Environment.GetEnvironmentVariable("TAPE_CLIENT_DATA") ?? throw new InvalidOperationException("Set TAPE_CLIENT_DATA locally.");
var output = Path.Combine(dataRoot, "geometry");
Directory.CreateDirectory(output);
using var provider = new DefaultFileProvider(args[0], SearchOption.TopDirectoryOnly, new VersionContainer(EGame.GAME_Valorant), StringComparer.OrdinalIgnoreCase);
provider.Initialize();
provider.SubmitKey(new FGuid(), new FAesKey(key));
provider.MappingsContainer = new FileUsmapTypeMappingsProvider(args[1]);
provider.LoadVirtualPaths();

var pending = new Queue<(string Path, FTransform Transform)>();
pending.Enqueue(($"/Game/Maps/{code}/{code}", FTransform.Identity));
var levels = new HashSet<string>();
var cache = new Dictionary<string, List<(FVector[] Positions, int[] Indices, bool Complex, bool KnifeQuery)>>();
long simpleTriangles = 0, complexTriangles = 0;
int components = 0, componentsWithoutShapes = 0;
var path = Path.Combine(output, $"{mapName}.collision.tri.gz");
var simplePath = Path.Combine(output, $"{mapName}.simple.tri.gz");
var temp = path + $".{Environment.ProcessId}.tmp";
var simpleTemp = simplePath + $".{Environment.ProcessId}.tmp";
try
{
    using (var zip = new GZipStream(File.Create(temp), CompressionLevel.Fastest))
    using (var simpleZip = new GZipStream(File.Create(simpleTemp), CompressionLevel.Fastest))
    using (var simpleWriter = new BinaryWriter(simpleZip))
    using (var queryWriter = new BinaryWriter(zip))
    {
        while (pending.TryDequeue(out var level))
        {
            if (!levels.Add(level.Path)) continue;
            CheckIdle();
            var exports = provider.LoadPackage(level.Path).GetExports().ToArray();
            foreach (var streaming in exports.Where(o => o.ExportType == "LevelStreamingAlwaysLoaded"))
            {
                var asset = streaming.GetOrDefault<FSoftObjectPath>("WorldAsset").AssetPathName.Text.Split('.')[0];
                pending.Enqueue((asset, streaming.GetOrDefault("LevelTransform", FTransform.Identity)));
            }
            foreach (var component in exports.OfType<UStaticMeshComponent>())
            {
                var instanceBody = component.GetOrDefault<FStructFallback>("BodyInstance");
                if (Excluded(instanceBody) ||
                    component.GetOrDefault<FName>("Mobility").Text == "EComponentMobility::Movable") continue;
                var mesh = component.GetLoadedStaticMesh();
                if (mesh is null) continue;
                if (!cache.TryGetValue(mesh.GetPathName(), out var shapes))
                {
                    var body = mesh.BodySetup.Load<UBodySetup>();
                    shapes = body is null ? [] : ReadBody(body);
                    cache.Add(mesh.GetPathName(), shapes);
                }
                if (shapes.Count == 0)
                {
                    componentsWithoutShapes++;
                    continue;
                }
                components++;
                var world = component.GetComponentTransform();
                var instances = component is UInstancedStaticMeshComponent inst
                    ? inst.GetInstances().Select(i => i.TransformData) : [FTransform.Identity];
                foreach (var instance in instances)
                foreach (var (positions, indices, complex, knifeQuery) in shapes)
                {
                    var transformed = positions.Select(v => level.Transform.TransformPosition(
                        world.TransformPosition(instance.TransformPosition(v)))).ToArray();
                    if (knifeQuery) WriteTriangles(queryWriter, transformed, indices);
                    if (!complex) WriteTriangles(simpleWriter, transformed, indices);
                    if (complex) complexTriangles += indices.Length / 3;
                    else simpleTriangles += indices.Length / 3;
                }
            }
        }
    }
    if (complexTriangles == 0 || simpleTriangles == 0)
        throw new InvalidDataException($"{mapName} extraction did not contain both simple and complex collision.");
    File.Move(temp, path, overwrite: true);
    File.Move(simpleTemp, simplePath, overwrite: true);
}
finally
{
    File.Delete(temp);
    File.Delete(simpleTemp);
}

var summary = JsonSerializer.Serialize(new
{
    map = mapName, build, mapping = Path.GetFileName(args[1]), levels = levels.Count,
    components, componentsWithoutShapes, simpleTriangles, complexTriangles,
    bytes = new FileInfo(path).Length, simpleBytes = new FileInfo(simplePath).Length, units = "Unreal cm, z up",
    kind = "always-loaded static mesh collision, complex Projectile query and separate simple shapes",
});
File.WriteAllText(Path.Combine(output, $"{mapName}.collision.json"), summary);
Console.WriteLine(summary);
return 0;

static void WriteTriangles(BinaryWriter writer, FVector[] transformed, int[] indices)
{
    foreach (var index in indices)
    {
        var v = transformed[index];
        writer.Write(v.X);
        writer.Write(v.Y);
        writer.Write(v.Z);
    }
}

static bool Excluded(FStructFallback? body)
{
    if (body is null) return false;
    if (body.GetOrDefault<FName>("CollisionEnabled").Text is "ECollisionEnabled::NoCollision" or "ECollisionEnabled::PhysicsOnly" ||
        body.GetOrDefault<FName>("CollisionProfileName").Text is "NoCollision" or "OverlapOnlyPawn" or "OverlapAll" or "OverlapAllDynamic")
        return true;
    var responses = body.GetOrDefault<FStructFallback>("CollisionResponses");
    return (responses?.GetOrDefault<FStructFallback[]>("ResponseArray") ?? []).Any(r =>
        r.GetOrDefault<FName>("Channel").Text == "Projectile" &&
        r.GetOrDefault<FName>("Response").Text is "ECollisionResponse::ECR_Ignore" or "ECollisionResponse::ECR_Overlap");
}

static List<(FVector[] Positions, int[] Indices, bool Complex, bool KnifeQuery)> ReadBody(UBodySetup body)
{
    var trace = body.GetOrDefault<ECollisionTraceFlag>("CollisionTraceFlag");
    var shapes = new List<(FVector[], int[], bool, bool)>();
    // Projectile_BaseAbility sets bTraceComplexOnMove. A default trace flag
    // still supplies its cooked triangle mesh for that query.
    if (trace != ECollisionTraceFlag.CTF_UseSimpleAsComplex)
    {
        foreach (var (format, bulk) in body.CookedFormatData?.Formats ?? [])
        {
            if (format.Text != "PhysXPC" || bulk.Data is not { Length: > 0 } data) continue;
            if (data.Length >= 16 && BitConverter.ToInt32(data, 0) == 4 &&
                BitConverter.ToInt32(data, 12) == 0) continue; // This wrapper has no triangle payload.
            var (positions, indices) = ReadTriangles(data);
            shapes.Add((positions, indices, true, true));
        }
    }
    if (trace == ECollisionTraceFlag.CTF_UseComplexAsSimple) return shapes;
    if (body.AggGeom is not { } agg) return shapes;
    var simpleAsComplex = trace == ECollisionTraceFlag.CTF_UseSimpleAsComplex;
    foreach (var hull in agg.ConvexElems)
    {
        if (hull.IndexData.Length == 0 || hull.IndexData.Length % 3 != 0 ||
            hull.IndexData.Any(i => i < 0 || i >= hull.VertexData.Length))
            throw new InvalidDataException($"Invalid convex topology in {body.GetPathName()}.");
        shapes.Add((hull.VertexData.Select(hull.Transform.TransformPosition).ToArray(), hull.IndexData, false, simpleAsComplex));
    }
    foreach (var box in agg.BoxElems)
    {
        var position = Enumerable.Range(0, 8).Select(i => box.Center + box.Rotation.Quaternion().RotateVector(new FVector(
            (i & 1) == 0 ? -box.X / 2 : box.X / 2,
            (i & 2) == 0 ? -box.Y / 2 : box.Y / 2,
            (i & 4) == 0 ? -box.Z / 2 : box.Z / 2))).ToArray();
        shapes.Add((position, [0,2,3,0,3,1,4,5,7,4,7,6,0,1,5,0,5,4,2,6,7,2,7,3,0,4,6,0,6,2,1,3,7,1,7,5], false, simpleAsComplex));
    }
    // Round colliders (brooms, tree trunks, pots on Bind, Abyss and Summit) become low-poly capsules.
    // Eight sides lose at most 8% of the radius, a couple of centimetres on a trunk.
    foreach (var sphere in agg.SphereElems)
        shapes.Add(Capsule(sphere.Center, FQuat.Identity, sphere.Radius, sphere.Radius, 0, simpleAsComplex));
    foreach (var sphyl in agg.SphylElems)
        shapes.Add(Capsule(sphyl.Center, sphyl.Rotation.Quaternion(), sphyl.Radius, sphyl.Radius, sphyl.Length, simpleAsComplex));
    foreach (var tapered in agg.TaperedCapsuleElems)
        shapes.Add(Capsule(tapered.Center, tapered.Rotation.Quaternion(), tapered.Radius0, tapered.Radius1, tapered.Length, simpleAsComplex));
    return shapes;
}

static (FVector[], int[], bool, bool) Capsule(FVector center, FQuat rotation, float bottom, float top, float length, bool query)
{
    // A UV-sphere split at its equator, the halves pushed apart along local Z by the capsule's length.
    const int sides = 8, rings = 3;
    var positions = new List<FVector>();
    for (int half = 0; half < 2; half++)
    for (int i = 0; i <= rings; i++)
    {
        var radius = half == 0 ? bottom : top;
        var phi = Math.PI / 2 * (half == 0 ? i - rings : i) / rings;
        var z = (half == 0 ? -length / 2 : length / 2) + radius * Math.Sin(phi);
        for (int k = 0; k < sides; k++)
        {
            var a = 2 * Math.PI * k / sides;
            var local = new FVector((float)(radius * Math.Cos(phi) * Math.Cos(a)), (float)(radius * Math.Cos(phi) * Math.Sin(a)), (float)z);
            positions.Add(center + rotation.RotateVector(local));
        }
    }
    var indices = new List<int>();
    for (int row = 0; row < 2 * (rings + 1) - 1; row++)
    for (int k = 0; k < sides; k++)
    {
        int a = row * sides + k, b = row * sides + (k + 1) % sides;
        indices.AddRange([a, b, b + sides, a, b + sides, a + sides]);
    }
    return (positions.ToArray(), indices.ToArray(), false, query);
}

static (FVector[], int[]) ReadTriangles(byte[] payload)
{
    // This shipped PhysXPC variant stores a cooked vertex array followed by a
    // section tag and the 16-bit triangle array. Fail closed on different cook layouts.
    using var input = new BinaryReader(new MemoryStream(payload, writable: false));
    var header = Convert.ToHexString(input.ReadBytes(34));
    if (header != "04000000000000000100000001000000000000000B00000000000000000B01000000")
        throw new InvalidDataException($"Unsupported PhysXPC triangle header {header}.");
    var vertices = input.ReadInt32();
    if (vertices is <= 0 or > 65536 || 46L + 12L * vertices > payload.Length)
        throw new InvalidDataException("Invalid PhysXPC vertex count.");
    var positions = new FVector[vertices];
    for (int i = 0; i < positions.Length; i++)
    {
        float x = input.ReadSingle(), y = input.ReadSingle(), z = input.ReadSingle();
        if (!float.IsFinite(x) || !float.IsFinite(y) || !float.IsFinite(z))
            throw new InvalidDataException("Non-finite PhysXPC vertex.");
        positions[i] = new FVector(x, y, z);
    }
    if (input.ReadInt32() != 0) throw new InvalidDataException("Unsupported PhysXPC triangle section tag.");
    var triangles = input.ReadInt32();
    if (triangles <= 0 || input.BaseStream.Position + 6L * triangles > payload.Length)
        throw new InvalidDataException("Invalid PhysXPC triangle count.");
    var indices = new int[3 * triangles];
    for (int i = 0; i < indices.Length; i++)
    {
        var index = input.ReadUInt16();
        if (index >= vertices) throw new InvalidDataException("Invalid PhysXPC vertex index.");
        indices[i] = index;
    }
    return (positions, indices);
}
