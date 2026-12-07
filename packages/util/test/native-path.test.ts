import { describe, expect, test } from "bun:test"
import { nativePath, resolveNativePath } from "../src/native-path.js"

describe("native path mappings", () => {
  test("matches whole directories, preferring the most specific mount", () => {
    const mappings = [
      { source: "/srv", target: "Z:\\all" },
      { source: "/srv/project", target: "\\\\nas.example.com\\share\\project" },
    ]

    expect(resolveNativePath("/srv/project/src/한 글.ts", mappings, false)).toBe(
      "\\\\nas.example.com\\share\\project\\src\\한 글.ts",
    )
    expect(resolveNativePath("/srv/project", mappings, false)).toBe("\\\\nas.example.com\\share\\project")
    expect(resolveNativePath("/srv/project-other/a.ts", mappings, false)).toBe("Z:\\all\\project-other\\a.ts")
    expect(resolveNativePath("/srv-other/a.ts", mappings, false)).toBeUndefined()
    expect(resolveNativePath("/SRV/project/a.ts", mappings, false)).toBeUndefined()
  })

  test("Windows sources ignore case and separator style, including drive and share roots", () => {
    expect(resolveNativePath("c:\\CODE\\app\\a.ts", [{ source: "C:/code", target: "/Volumes/code" }], false)).toBe(
      "/Volumes/code/app/a.ts",
    )
    expect(resolveNativePath("C:\\a.ts", [{ source: "c:/", target: "D:\\" }], false)).toBe("D:\\a.ts")
    expect(
      resolveNativePath("\\\\NAS\\share\\dir\\a.ts", [{ source: "//nas/share", target: "/mnt/share" }], false),
    ).toBe("/mnt/share/dir/a.ts")
    expect(resolveNativePath("/a.ts", [{ source: "/", target: "//192.168.0.2/share" }], false)).toBe(
      "\\\\192.168.0.2\\share\\a.ts",
    )
  })

  test("only the explicitly local server may use an unmapped path", () => {
    expect(resolveNativePath("/home/me/a.txt", [], false)).toBeUndefined()
    expect(resolveNativePath("/home/me/a.txt", [], true)).toBe("/home/me/a.txt")
    expect(resolveNativePath("C:/work/a.txt", [], true)).toBe("C:/work/a.txt")
    expect(resolveNativePath("/home/me/a.txt", [{ source: "/home", target: "/mnt" }], true)).toBe("/mnt/me/a.txt")
  })

  test.each([
    "",
    "relative/file",
    "~/file",
    "C:relative",
    "file:///C:/work",
    "https://example.com",
    "/srv/../private",
    "/srv/./a",
    "C:\\work\\..\\private",
    "\\\\?\\C:\\work",
    "\\\\.\\pipe\\name",
    "C:\\work\\file.txt:stream",
    "C:\\work\\CON.txt",
    "C:\\work\\trailing.",
    "C:\\work\\trailing ",
    "/srv/\0bad",
    "/srv/\nfile",
    "//nas",
    "//nas/../file",
  ])("rejects unsafe or non-absolute path %j", (value) => {
    expect(nativePath(value)).toBeUndefined()
    expect(resolveNativePath(value, [], true)).toBeUndefined()
  })

  test("rejects filenames that would change meaning on the mapped OS instead of using a broader mount", () => {
    const mappings = [
      { source: "/srv", target: "/Volumes/all" },
      { source: "/srv/project", target: "Z:\\project" },
    ]

    for (const file of ["dir\\file", "bad:name", "CON", "trailing."]) {
      expect(resolveNativePath(`/srv/project/${file}`, mappings, false)).toBeUndefined()
    }
    expect(resolveNativePath("/srv/file", [{ source: "/srv", target: "relative" }], false)).toBeUndefined()
  })
})
