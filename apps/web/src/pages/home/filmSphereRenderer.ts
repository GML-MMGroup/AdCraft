// Ray-cast the tiled surface in one draw. A 4 × 4 atlas holds two cuts from
// each of eight films, so the entire wall shares one muted video decoder.
const vertexSource = `
  attribute vec2 position;
  void main() { gl_Position = vec4(position, 0.0, 1.0); }
`;

const fragmentSource = `
  precision highp float;
  uniform vec2 viewport;
  uniform float radius;
  uniform vec2 rotation;
  uniform sampler2D films;

  void main() {
    vec2 screen = (gl_FragCoord.xy - viewport * 0.5) / radius;
    const float camera = 2.28;
    vec3 ray = normalize(vec3(screen, -sqrt(camera * camera - 1.0)));
    float depth = -camera * ray.z;
    float discriminant = depth * depth - (camera * camera - 1.0);
    vec3 grout = vec3(0.032, 0.036, 0.044);
    if (discriminant <= 0.0) { gl_FragColor = vec4(grout, 1.0); return; }
    vec3 normal = vec3(0.0, 0.0, camera) + ray * (depth - sqrt(discriminant));

    float c = cos(rotation.y), s = sin(rotation.y);
    vec2 yz = mat2(c, s, -s, c) * normal.yz;
    float longitude = atan(normal.x, yz.y) - rotation.x;
    // Mercator spacing shrinks both axes together towards the poles, keeping
    // each film 16:9 on the surface before camera foreshortening.
    float latitude = clamp(yz.x, -0.995, 0.995);
    float mercator = 0.5 * log((1.0 + latitude) / (1.0 - latitude));
    const float columnAngle = 6.2831853 / 20.0;
    vec2 grid = vec2(longitude, -mercator * (16.0 / 9.0)) / columnAngle + 0.5;
    vec2 cell = floor(grid);
    vec2 uv = fract(grid);
    float slot = mod(mod(cell.x + 10.0, 20.0) - 10.0 + cell.y * 5.0, 16.0);
    vec2 atlasCell = vec2(mod(slot, 4.0), floor(slot / 4.0));
    vec3 film = texture2D(films, (atlasCell + clamp(uv, 0.002, 0.998)) * 0.25).rgb;

    vec2 halfSize = vec2(8.0 / 9.0, 0.5);
    vec2 corner = abs((uv - 0.5) * halfSize * 2.0) - halfSize + 0.061;
    float edge = length(max(corner, 0.0)) + min(max(corner.x, corner.y), 0.0) - 0.042;
    float coverage = 1.0 - smoothstep(-0.002, 0.004, edge);
    float bevel = smoothstep(-0.018, -0.005, edge);
    float facing = clamp(dot(normal, -ray), 0.0, 1.0);
    film *= 0.70 + 0.30 * facing;
    film = mix(film, vec3(0.60, 0.62, 0.65), bevel * (0.10 + (1.0 - uv.y) * 0.23));
    gl_FragColor = vec4(mix(grout, film, coverage), 1.0);
  }
`;

export function sphereRadius(width: number, height: number) {
  return Math.max(Math.hypot(width, height) * 0.493, Math.max(width, height) * 0.53);
}

export function createFilmSphereRenderer(canvas: HTMLCanvasElement) {
  const gl = canvas.getContext("webgl", { alpha: false, antialias: false, depth: false, powerPreference: "low-power" });
  if (!gl) return null;
  const program = gl.createProgram();
  const buffer = gl.createBuffer();
  const texture = gl.createTexture();

  const dispose = () => {
    gl.deleteBuffer(buffer);
    gl.deleteTexture(texture);
    gl.deleteProgram(program);
  };

  if (!program || !buffer || !texture) { dispose(); return null; }
  for (const [type, source] of [[gl.VERTEX_SHADER, vertexSource], [gl.FRAGMENT_SHADER, fragmentSource]] as const) {
    const shader = gl.createShader(type);
    if (!shader) { dispose(); return null; }
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) { dispose(); return null; }
  gl.useProgram(program);
  const position = gl.getAttribLocation(program, "position");
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const rotation = gl.getUniformLocation(program, "rotation");
  const viewport = gl.getUniformLocation(program, "viewport");
  const radius = gl.getUniformLocation(program, "radius");

  return {
    resize(width: number, height: number) {
      const scale = Math.min(window.devicePixelRatio || 1, 1.5, 2048 / Math.max(width, height));
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(viewport, canvas.width, canvas.height);
      gl.uniform1f(radius, sphereRadius(canvas.width, canvas.height));
    },
    upload(frame: HTMLImageElement | HTMLVideoElement) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, frame);
    },
    draw(yaw: number, pitch: number) {
      gl.uniform2f(rotation, yaw, pitch);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
    dispose,
  };
}
