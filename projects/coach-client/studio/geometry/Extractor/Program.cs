using CUE4Parse.FileProvider;
using CUE4Parse.UE4.Versions;
using CUE4Parse.Encryption.Aes;
using CUE4Parse.UE4.Assets.Exports;
using CUE4Parse.UE4.Assets.Exports.Material;
using CUE4Parse.UE4.Assets.Exports.StaticMesh;
using CUE4Parse.UE4.Assets.Exports.Texture;
using CUE4Parse.UE4.Objects.Core.Misc;
using CUE4Parse.UE4.Objects.Core.Math;
using CUE4Parse.UE4.Objects.UObject;
using CUE4Parse.UE4.Assets.Exports.Component.StaticMesh;
using CUE4Parse_Conversion.Textures;
using SkiaSharp;
using System.Diagnostics;
using System.IO.Compression;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Security.Cryptography;

// Two outputs per map, both local only (never committed or uploaded):
//  <Map>.tri.gz   positions only, lowest render LOD, as before.
//  <Map>.scene.*  what the Tape viewer draws: each mesh once (LOD0) plus instance matrices, base colours and
//                 small base-colour textures. See Scene below for the layout.
const int SceneVersion = 3;
if (args.Length is < 2 or > 3) {
    Console.Error.WriteLine("Usage: Extractor <Paks directory> <usmap> [map]");
    Environment.ExitCode = 2;
    return;
}
if (Valorant()) throw new Exception("Close VALORANT before reading archives.");
var dataRoot = Environment.GetEnvironmentVariable("TAPE_STUDIO_DATA") ?? throw new InvalidOperationException("Set TAPE_STUDIO_DATA locally.");
var output = Path.Combine(dataRoot, "geometry");
Directory.CreateDirectory(output);
// IoStore index identity changes with the installed build, even if a patch label is absent.
var build = Convert.ToHexString(SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(
    string.Join("\n", Directory.GetFiles(args[0], "*.utoc").Order().Select(p => {
        var f = new FileInfo(p); return $"{f.Name}:{f.Length}:{f.LastWriteTimeUtc.Ticks}";
    })))));
using var provider = new DefaultFileProvider(args[0], SearchOption.TopDirectoryOnly, new VersionContainer(EGame.GAME_Valorant), StringComparer.OrdinalIgnoreCase);
provider.Initialize();
if (Environment.GetEnvironmentVariable("VALORANT_ARCHIVE_KEY") is not { Length: > 0 } archiveKey)
    throw new InvalidOperationException("Set VALORANT_ARCHIVE_KEY locally.");
provider.SubmitKey(new FGuid(), new FAesKey(archiveKey));
provider.MappingsContainer = new CUE4Parse.MappingsProvider.Usmap.FileUsmapTypeMappingsProvider(args[1]);
provider.LoadVirtualPaths();
var maps = new Dictionary<string,string> { ["Bind"]="Duality", ["Lotus"]="Jam", ["Abyss"]="Infinity", ["Summit"]="Plummet" };
foreach(var (name, code) in maps) {
 if(args.Length>2 && args[2]!=name) continue;
 var metadataPath=Path.Combine(output,name+".json");
 if(File.Exists(metadataPath) && File.Exists(Path.Combine(output,name+".tri.gz")) && File.Exists(Path.Combine(output,name+".scene.json.gz"))) {
  using var previous=JsonDocument.Parse(File.ReadAllText(metadataPath));
  if(previous.RootElement.TryGetProperty("build",out var oldBuild) && oldBuild.GetString()==build
     && previous.RootElement.TryGetProperty("scene_version",out var sv) && sv.GetInt32()==SceneVersion) {
   Console.WriteLine($"{name}: installed build already extracted"); continue;
  }
 }
 var timer=Stopwatch.StartNew();
 long triangles=0; int components=0, hidden=0, blueprint=0;
 var pending=new Queue<(string path,FTransform transform)>();
 pending.Enqueue(($"/Game/Maps/{code}/{code}", FTransform.Identity));
 var seen=new HashSet<string>();
 var scene=new Scene(provider);
 var temporary=Path.Combine(output,name+".tri.gz.tmp");
 using(var file=File.Create(temporary)) using(var zip=new GZipStream(file,CompressionLevel.Fastest)) using(var writer=new BinaryWriter(zip)) {
 while(pending.TryDequeue(out var level)) {
  if(!seen.Add(level.path)) continue;
  if(Valorant()) throw new Exception("VALORANT started; extraction stopped.");
  var package=provider.LoadPackage(level.path);
  var exports=package.GetExports().ToArray();
  foreach(var streaming in exports.Where(o=>o.ExportType=="LevelStreamingAlwaysLoaded")) {
   var asset=streaming.GetOrDefault<FSoftObjectPath>("WorldAsset").AssetPathName.Text.Split('.')[0];
   var transform=streaming.GetOrDefault("LevelTransform",FTransform.Identity);
   pending.Enqueue((asset,transform));
  }
  foreach(var actor in exports.Where(o=>o.ExportType.StartsWith("BP_Callout"))) {
   var root=actor.GetOrDefault<FPackageIndex?>("RootComponent");
   if(root!=null && !root.IsNull && root.TryLoad(out UObject? r) && r!=null) scene.Callout(level.transform.TransformPosition(Template.Place(r)(FVector.ZeroVector)));
  }
  foreach(var component in exports.OfType<UStaticMeshComponent>()) {
   var mesh=component.GetLoadedStaticMesh();
   if(mesh==null) {
    // Placed Blueprints (doors, trees) keep the mesh, and often the transform, in the class's component
    // template. The triangle file never had them; the scene reads them through the template.
    var placed=Template.Mesh(component);
    if(placed==null || Template.Hidden(component)) continue;
    var placedLods=placed.RenderData?.LODs?.Where(l=>l.PositionVertexBuffer?.Verts.Length>0 && l.IndexBuffer?.Length>0).ToArray();
    if(placedLods==null || placedLods.Length==0) continue;
    var instancesBp=component is UInstancedStaticMeshComponent ib ? ib.GetInstances().Select(i=>i.TransformData).ToArray() : new[]{FTransform.Identity};
    blueprint++;
    scene.Add(component, placed, placedLods[0], level.transform, Template.Place(component), instancesBp);
    continue;
   }
   var lods=mesh.RenderData?.LODs?.Where(l=>l.PositionVertexBuffer?.Verts.Length>0 && l.IndexBuffer?.Length>0).ToArray();
   if(lods==null || lods.Length==0) throw new Exception($"No render LOD: {mesh.Name}");
   var lod=lods[^1];
   var world=component.GetComponentTransform();
   var instances=component is UInstancedStaticMeshComponent inst ? inst.GetInstances().Select(i=>i.TransformData).ToArray() : new[]{FTransform.Identity};
   foreach(var instance in instances) {
    var positions=lod.PositionVertexBuffer!.Verts!.Select(v=>level.transform.TransformPosition(world.TransformPosition(instance.TransformPosition(v)))).ToArray();
    foreach(var index in lod.IndexBuffer!.Buffer ?? throw new InvalidDataException("Missing mesh index data")) {
     var v=positions[index]; writer.Write(v.X); writer.Write(v.Y); writer.Write(v.Z);
    }
    triangles+=lod.IndexBuffer.Length/3;
   }
   components++;
   // The scene skips what the game never draws (blockers, editor helpers); the triangle file keeps them as before.
   if(Hidden(component)) { hidden++; continue; }
   scene.Add(component, mesh, lods[0], level.transform, world.TransformPosition, instances);
  }
  Console.WriteLine($"{name}: {seen.Count} levels, {components} components, {triangles} triangles");
 }
 }
 File.Move(temporary,Path.Combine(output,name+".tri.gz"),true);
 var stats=scene.Write(output, name, () => { if(Valorant()) throw new Exception("VALORANT started; extraction stopped."); });
 // alignment.py's report describes the triangle file, which only changes with the build: keep it across scene-only reruns.
 JsonElement? alignment=null;
 if(File.Exists(metadataPath)) {
  using var previous=JsonDocument.Parse(File.ReadAllText(metadataPath));
  if(previous.RootElement.TryGetProperty("build",out var b) && b.GetString()==build && previous.RootElement.TryGetProperty("alignment",out var a)) alignment=a.Clone();
 }
 File.WriteAllText(metadataPath,JsonSerializer.Serialize(new {map=name,build,triangles,components,levels=seen.Count,seconds=timer.Elapsed.TotalSeconds,bytes=new FileInfo(Path.Combine(output,name+".tri.gz")).Length,units="Unreal cm, z up",kind="lowest render LOD, static always-loaded levels",mapping=Path.GetFileName(args[1]),
  scene_version=SceneVersion, scene=new {stats.meshes, stats.groups, stats.instances, stats.triangles, stats.materials, stats.textures, stats.doors, hidden, blueprint, stats.bytes}, alignment}));
 Console.WriteLine($"{name}: scene {JsonSerializer.Serialize(stats)}");
}

static bool Valorant() => Process.GetProcesses().Any(p => p.ProcessName.StartsWith("VALORANT", StringComparison.OrdinalIgnoreCase));

static bool Hidden(UStaticMeshComponent c) =>
 c.GetOrDefault("bHiddenInGame", false) || !c.GetOrDefault("bVisible", true) || !c.GetOrDefault("bRenderInMainPass", true)
 || (c.Outer?.Load() is UObject actor && actor.GetOrDefault("bHidden", false));

/// <summary>A component's own property, else its Blueprint template's (which is where unchanged defaults live).</summary>
static class Template {
 static IEnumerable<UObject> Chain(UObject o) { for(UObject? x=o; x!=null; x=x.Template?.Load()) yield return x; }
 static T Get<T>(UObject o, string name, T fallback) {
  foreach(var x in Chain(o)) if(x.Properties.Any(p=>p.Name.Text==name)) return x.GetOrDefault(name, fallback);
  return fallback;
 }
 public static UStaticMesh? Mesh(UStaticMeshComponent c) {
  foreach(var x in Chain(c)) { var i=x.GetOrDefault<FPackageIndex?>("StaticMesh"); if(i!=null && !i.IsNull && i.TryLoad<UStaticMesh>(out var m)) return m; }
  return null;
 }
 public static bool Hidden(UObject c) => Get(c,"bHiddenInGame",false) || !Get(c,"bVisible",true) || !Get(c,"bRenderInMainPass",true)
  || (c.Outer?.Load() is UObject actor && actor.GetOrDefault("bHidden", false));
 /// <summary>Component space to world: its relative transform, then its attach parent's, up to the actor's root.</summary>
 public static Func<FVector,FVector> Place(UObject c) {
  var local=new FTransform(Get(c,"RelativeRotation",new FRotator(0,0,0)).Quaternion(), Get(c,"RelativeLocation",FVector.ZeroVector), Get(c,"RelativeScale3D",FVector.OneVector));
  var parent=Get<FPackageIndex?>(c,"AttachParent",null);
  var up=parent!=null && !parent.IsNull && parent.TryLoad(out UObject? p) && p!=null ? Place(p) : (v=>v);
  return v=>up(local.TransformPosition(v));
 }
}

record SceneStats(int meshes, int groups, int instances, long triangles, int materials, int textures, int doors, long[] bytes);

/// <summary>
/// The viewer's copy of a map. Files, all little-endian:
///  scene.json.gz   meshes, groups (a mesh with its materials and its instances), materials, textures, doors.
///  scene0.bin.gz / scene1.bin.gz   tier 0 is structure (anything over BigCm across, and doors), tier 1 the rest.
///    A mesh: positions as uint16 x3 within its box, UVs as uint16 x2 within its UV box, then uint16 or uint32
///    indices, each block padded to 4 bytes. A group: float32 3x4 row-major matrices to Unreal world cm.
///  tex.bin      JPEG base-colour textures, at most TexPx on a side, back to back.
/// Tiers let a phone draw the walls and floors before the props and textures arrive.
/// </summary>
class Scene(IFileProvider provider) {
 const double BigCm = 400;
 const float PlayMarginCm = 1500;
 // Sky domes and star sprites are kilometres across; they hide the sun and the viewer has its own sky.
 const double SkyCm = 300000;
 const int TexPx = 384;
 // Actors the game moves or removes during a round. Their meshes are kept apart so the viewer can mark them.
 static readonly Regex Moving = new("Drawbridge|DescentBox|WindowShield|WallPlate|TimedDoor|RotatingDoor|SlidingDoor", RegexOptions.IgnoreCase);
 // Gameplay helpers the game never shows (ability targeting surfaces, blockers), placed as ordinary meshes.
 static readonly Regex Helper = new("NavMesh|Targeting|Blocker|Blocking|Collision|_For_Volumes", RegexOptions.IgnoreCase);
 readonly Dictionary<string,int> meshIndex=new();
 readonly List<(UStaticMesh mesh, FStaticMeshLODResources lod)> meshes=new();
 readonly Dictionary<string,int> materialIndex=new();
 readonly List<string> materials=new();
 readonly Dictionary<string,Group> groups=new();
 readonly List<int[]> texAverages=new();

 class Group { public int Mesh; public int[] Materials=[]; public List<float[]> Matrices=new(); public string? Actor, Class; public double Size; public List<FVector> Centers=new(); }
 readonly List<FVector> callouts=new();
 /// <summary>Callout volumes mark where rounds are played; tier 0 keeps to them plus a margin.</summary>
 public void Callout(FVector at) => callouts.Add(at);

 public void Add(UStaticMeshComponent c, UStaticMesh mesh, FStaticMeshLODResources lod, FTransform level, Func<FVector,FVector> place, FTransform[] instances) {
  var path=mesh.GetPathName();
  if(Helper.IsMatch(mesh.Name)) return;
  if(!meshIndex.TryGetValue(path,out var m)) { m=meshes.Count; meshIndex[path]=m; meshes.Add((mesh,lod)); }
  var overrides=c.GetOrDefault<FPackageIndex[]>("OverrideMaterials") ?? [];
  var slots=mesh.StaticMaterials?.Length ?? mesh.Materials?.Length ?? 0;
  var mats=new int[slots];
  for(int s=0;s<slots;s++) {
   var chosen=s<overrides.Length && !overrides[s].IsNull ? overrides[s] : null;
   var p=chosen?.ResolvedObject?.GetPathName() ?? mesh.StaticMaterials?[s].MaterialInterface?.ResolvedObject?.GetPathName() ?? mesh.Materials?[s]?.ResolvedObject?.GetPathName();
   mats[s]=p==null ? -1 : Material(p);
  }
  string? actor=null, cls=null;
  if(c.Outer?.Load() is UObject owner && Moving.IsMatch(owner.ExportType)) { actor=owner.Name; cls=owner.ExportType; }
  var key=actor!=null ? $"{path}|{actor}|{c.Name}" : $"{path}|{string.Join(",",mats)}";
  if(!groups.TryGetValue(key,out var g)) groups[key]=g=new Group{Mesh=m,Materials=mats,Actor=actor,Class=cls};
  var bounds=lod.PositionVertexBuffer!.Verts;
  var lo=new FVector(bounds.Min(v=>v.X),bounds.Min(v=>v.Y),bounds.Min(v=>v.Z));
  var hi=new FVector(bounds.Max(v=>v.X),bounds.Max(v=>v.Y),bounds.Max(v=>v.Z));
  foreach(var instance in instances) {
   FVector T(FVector v)=>level.TransformPosition(place(instance.TransformPosition(v)));
   // Affine maps compose exactly, so read the matrix off the composed map.
   var o=T(FVector.ZeroVector); var x=T(new FVector(1,0,0))-o; var y=T(new FVector(0,1,0))-o; var z=T(new FVector(0,0,1))-o;
   g.Matrices.Add([x.X,y.X,z.X,o.X, x.Y,y.Y,z.Y,o.Y, x.Z,y.Z,z.Z,o.Z]);
   var size=(T(hi)-T(lo)).Size();
   g.Centers.Add(T((lo+hi)*0.5f));
   g.Size=Math.Max(g.Size,size);
  }
 }

 int Material(string path) {
  if(!materialIndex.TryGetValue(path,out var i)) { i=materials.Count; materialIndex[path]=i; materials.Add(path); }
  return i;
 }

 public SceneStats Write(string folder, string map, Action check) {
  var tier=new int[meshes.Count];                 // a mesh is tier 0 if any of its groups is
  Array.Fill(tier,2);                             // 2: no group left, not written
  // Textures: one JPEG per distinct base-colour texture, shared across materials.
  var texIndex=new Dictionary<string,int>();
  var texJson=new List<object>();
  var texFile=new MemoryStream();
  var described=materials.Select(path=>DescribeMaterial(path, texIndex, texJson, texFile)).ToList();
  var matJson=described.Cast<object>().ToList();
  // Translucent pieces are mostly light shafts, fog and effect cards; glass and water are the ones worth seeing.
  bool Shown(int m) => m<0 || described[m].blend!="translucent" || SeeThrough.IsMatch(described[m].name);
  var kept=groups.Values.Where(g=>g.Actor!=null || (g.Size<=SkyCm && g.Materials.Any(Shown))).ToList();
  foreach(var g in kept) tier[g.Mesh]=1;
  var plo=new FVector(float.MaxValue,float.MaxValue,float.MaxValue); var phi=new FVector(float.MinValue,float.MinValue,float.MinValue);
  foreach(var c in callouts) { plo=new FVector(Math.Min(plo.X,c.X),Math.Min(plo.Y,c.Y),Math.Min(plo.Z,c.Z)); phi=new FVector(Math.Max(phi.X,c.X),Math.Max(phi.Y,c.Y),Math.Max(phi.Z,c.Z)); }
  bool Near(FVector p) => callouts.Count==0 || (p.X>=plo.X-PlayMarginCm && p.X<=phi.X+PlayMarginCm && p.Y>=plo.Y-PlayMarginCm && p.Y<=phi.Y+PlayMarginCm && p.Z>=plo.Z-PlayMarginCm && p.Z<=phi.Z+PlayMarginCm);
  foreach(var g in kept) if(g.Actor!=null || (g.Size>=BigCm && g.Centers.Any(Near))) tier[g.Mesh]=0;
  var streams=new[]{new MemoryStream(),new MemoryStream()};
  var meshJson=new List<object>();
  long tris=0;
  for(int i=0;i<meshes.Count;i++) {
   var (mesh,lod)=meshes[i];
   if(tier[i]==2) { meshJson.Add(new { name=mesh.Name, tier=2 }); continue; }
   var w=new BinaryWriter(streams[tier[i]]);
   var offset=w.BaseStream.Position;
   var verts=lod.PositionVertexBuffer!.Verts;
   float[] lo=[verts.Min(v=>v.X),verts.Min(v=>v.Y),verts.Min(v=>v.Z)], hi=[verts.Max(v=>v.X),verts.Max(v=>v.Y),verts.Max(v=>v.Z)];
   for(int k=0;k<3;k++) if(hi[k]<=lo[k]) hi[k]=lo[k]+1;
   foreach(var v in verts) { w.Write(Q(v.X,lo[0],hi[0])); w.Write(Q(v.Y,lo[1],hi[1])); w.Write(Q(v.Z,lo[2],hi[2])); }
   Pad(w);
   var uvs=lod.VertexBuffer?.UV?.Select(u=>u.UV.Length>0 ? u.UV[0] : default).ToArray() ?? new CUE4Parse.UE4.Objects.Meshes.FMeshUVFloat[verts.Length];
   if(uvs.Length!=verts.Length) uvs=new CUE4Parse.UE4.Objects.Meshes.FMeshUVFloat[verts.Length];
   float[] ulo=[uvs.Length>0?uvs.Min(u=>u.U):0, uvs.Length>0?uvs.Min(u=>u.V):0], uhi=[uvs.Length>0?uvs.Max(u=>u.U):1, uvs.Length>0?uvs.Max(u=>u.V):1];
   for(int k=0;k<2;k++) if(uhi[k]<=ulo[k]) uhi[k]=ulo[k]+1;
   foreach(var u in uvs) { w.Write(Q(u.U,ulo[0],uhi[0])); w.Write(Q(u.V,ulo[1],uhi[1])); }
   var index=lod.IndexBuffer!.Buffer ?? throw new InvalidDataException("Missing mesh index data");
   var wide=verts.Length>65535;
   foreach(var ix in index) { if(wide) w.Write((uint)ix); else w.Write((ushort)ix); }
   Pad(w);
   tris+=index.Length/3;
   meshJson.Add(new { name=mesh.Name, tier=tier[i], off=offset, verts=verts.Length, indices=index.Length, wide, lo, hi, uvlo=ulo, uvhi=uhi,
    sections=(lod.Sections ?? []).Select(s=>new[]{s.FirstIndex, s.NumTriangles*3, s.MaterialIndex}).ToArray() });
  }
  var groupJson=new List<object>();
  long instanceCount=0;
  foreach(var g in kept.OrderBy(g=>g.Mesh)) {
   var t=tier[g.Mesh];
   var w=new BinaryWriter(streams[t]);
   var offset=w.BaseStream.Position;
   foreach(var mtx in g.Matrices) foreach(var f in mtx) w.Write(f);
   instanceCount+=g.Matrices.Count;
   groupJson.Add(g.Actor==null ? new { mesh=g.Mesh, tier=t, off=offset, n=g.Matrices.Count, mats=g.Materials }
                               : new { mesh=g.Mesh, tier=t, off=offset, n=g.Matrices.Count, mats=g.Materials, actor=g.Actor, cls=g.Class });
  }
  check();
  var bytes=new long[4];                         // tier 0, tier 1, textures, index
  for(int t=0;t<2;t++) {
   var file=Path.Combine(folder,$"{map}.scene{t}.bin.gz");
   using(var f=File.Create(file+".tmp")) using(var gz=new GZipStream(f,CompressionLevel.SmallestSize)) streams[t].WriteTo(gz);
   File.Move(file+".tmp",file,true);
   bytes[t]=new FileInfo(file).Length;
  }
  File.WriteAllBytes(Path.Combine(folder,$"{map}.tex.bin.tmp"),texFile.ToArray());
  File.Move(Path.Combine(folder,$"{map}.tex.bin.tmp"),Path.Combine(folder,$"{map}.tex.bin"),true);
  bytes[2]=texFile.Length;
  var doors=kept.Where(g=>g.Actor!=null).Select(g=>g.Actor).Distinct().Count();
  var json=JsonSerializer.Serialize(new { version=1, play=callouts.Count==0 ? null : new[]{plo.X-PlayMarginCm,plo.Y-PlayMarginCm,plo.Z-PlayMarginCm,phi.X+PlayMarginCm,phi.Y+PlayMarginCm,phi.Z+PlayMarginCm}, units="Unreal cm, z up", tiers=new[]{bytes[0],bytes[1]}, texbytes=bytes[2],
   meshes=meshJson, groups=groupJson, materials=matJson, textures=texJson });
  var jsonFile=Path.Combine(folder,$"{map}.scene.json.gz");
  using(var f=File.Create(jsonFile+".tmp")) using(var gz=new GZipStream(f,CompressionLevel.SmallestSize)) gz.Write(System.Text.Encoding.UTF8.GetBytes(json));
  File.Move(jsonFile+".tmp",jsonFile,true);
  bytes[3]=new FileInfo(jsonFile).Length;
  return new SceneStats(meshes.Count, kept.Count, (int)instanceCount, tris, materials.Count, texJson.Count, doors, bytes);
 }

 static ushort Q(float v, float lo, float hi) => (ushort)Math.Clamp(Math.Round((v-lo)/(hi-lo)*65535),0,65535);
 static void Pad(BinaryWriter w) { while(w.BaseStream.Position%4!=0) w.Write((byte)0); }

 static readonly string[] DiffuseNames=["PM_Diffuse","Albedo_DF","Diffuse","Diffuse A","Texture A","Base Color","BaseColor","Albedo"];
 static readonly string[] TintNames=["DiffuseColor","Layer A Tint","Base Color Tint","Tint","Color"];

 record Described(string name, int[] color, int[] tint, int tex, string blend);
 static readonly Regex SeeThrough = new("Glass|Window|Water|River", RegexOptions.IgnoreCase);

 Described DescribeMaterial(string path, Dictionary<string,int> texIndex, List<object> texJson, MemoryStream texFile) {
  var shortName=path.Split('.').Last();
  int[] tint=[255,255,255]; int[] color=[150,150,150]; int tex=-1; var blend="opaque";
  try {
   if(provider.TryLoadPackageObject<UMaterialInterface>(path, out var material)) {
    var p=new CMaterialParams2();
    material.GetParams(p, EMaterialDepth.AllLayers);
    blend=p.BlendMode switch { EBlendMode.BLEND_Translucent or EBlendMode.BLEND_Additive or EBlendMode.BLEND_Modulate => "translucent", EBlendMode.BLEND_Masked => "masked", _ => "opaque" };
    foreach(var n in TintNames) if(p.Colors.TryGetValue(n,out var c)) { var s=c.ToFColor(true); tint=[s.R,s.G,s.B]; break; }
    UTexture? texture=null;
    foreach(var n in DiffuseNames) if(p.Textures.TryGetValue(n,out var t) && t.TryLoad<UTexture>(out var loaded) && loaded is { IsNormalMap: false }) { texture=loaded; break; }
    if(texture!=null) {
     var key=texture.GetPathName();
     if(!texIndex.TryGetValue(key,out tex)) {
      var encoded=Encode(texture);
      if(encoded!=null) {
       tex=texJson.Count; texIndex[key]=tex;
       texJson.Add(new { off=texFile.Position, len=encoded.Value.jpeg.Length });
       texAverages.Add(encoded.Value.avg);
       texFile.Write(encoded.Value.jpeg);
      } else tex=-1;
     }
    }
    if(tex>=0) {
     var avg=texAverages[tex];
     color=[Mul(avg[0],tint[0]),Mul(avg[1],tint[1]),Mul(avg[2],tint[2])];
    } else color=(int[])tint.Clone();
   }
  } catch(Exception e) { Console.WriteLine($"material {shortName}: {e.Message}"); }
  return new Described(shortName, color, tint, tex, blend);
 }

 // Multiply two sRGB bytes in linear light.
 static int Mul(int a, int b) => (int)Math.Round(ToSrgb(ToLinear(a/255.0)*ToLinear(b/255.0))*255);
 static double ToLinear(double c) => c<=0.04045 ? c/12.92 : Math.Pow((c+0.055)/1.055,2.4);
 static double ToSrgb(double c) => c<=0.0031308 ? c*12.92 : 1.055*Math.Pow(c,1/2.4)-0.055;

 static (byte[] jpeg, int[] avg)? Encode(UTexture texture) {
  var mip=texture.GetMipByMaxSize(TexPx);
  if(mip==null) return null;
  var decoded=TextureDecoder.Decode(texture, mip, ETexturePlatform.DesktopMobile, 0);
  if(decoded==null) return null;
  var colorType=decoded.PixelFormat switch {
   EPixelFormat.PF_B8G8R8A8 => SKColorType.Bgra8888,
   EPixelFormat.PF_R8G8B8A8 => SKColorType.Rgba8888,
   EPixelFormat.PF_G8 => SKColorType.Gray8,
   _ => SKColorType.Unknown };
  if(colorType==SKColorType.Unknown) return null;
  var info=new SKImageInfo(decoded.Width, decoded.Height, colorType, SKAlphaType.Unpremul);
  using var bitmap=new SKBitmap(info);
  System.Runtime.InteropServices.Marshal.Copy(decoded.Data, 0, bitmap.GetPixels(), Math.Min(decoded.Data.Length, info.BytesSize));
  long r=0,g=0,b=0; int n=0;
  for(int y=0;y<bitmap.Height;y++) for(int x=0;x<bitmap.Width;x++) { var c=bitmap.GetPixel(x,y); r+=c.Red; g+=c.Green; b+=c.Blue; n++; }
  using var image=SKImage.FromBitmap(bitmap);
  using var data=image.Encode(SKEncodedImageFormat.Jpeg, 84);
  return (data.ToArray(), [(int)(r/Math.Max(n,1)),(int)(g/Math.Max(n,1)),(int)(b/Math.Max(n,1))]);
 }
}
