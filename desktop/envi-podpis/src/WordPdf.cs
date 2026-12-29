using System;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Xml;
using System.Xml.Linq;
using System.Text.RegularExpressions;

namespace EnviPodpis
{
    internal static class WordPdf
    {
        internal static bool IsDocx(string name) { return name.EndsWith(".docx", StringComparison.OrdinalIgnoreCase); }
        internal static bool Supported(string name)
        {
            return name.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase) ||
                (IsDocx(name) && !name.StartsWith("~$"));
        }

        // Do not open macro documents, embedded objects, linked templates or active fields from mail.
        private static void CheckPackage(byte[] bytes)
        {
            using (var zip = new ZipArchive(new MemoryStream(bytes), ZipArchiveMode.Read))
            {
                if (zip.Entries.Count > 4096 || zip.Entries.Sum(e => e.Length) > 160L * 1024 * 1024 ||
                    zip.GetEntry("word/document.xml") == null || zip.GetEntry("[Content_Types].xml") == null)
                    throw new IOException("Nieprawidłowy lub zbyt duży DOCX.");
                foreach (var part in zip.Entries)
                {
                    string path = part.FullName.ToLowerInvariant();
                    if (path.Contains("vbaproject") || path.Contains("/embeddings/") || path.Contains("/activex/"))
                        throw new IOException("DOCX zawiera makra lub osadzone obiekty. Zapisz PDF w Wordzie.");
                    if (!path.EndsWith(".xml") && !path.EndsWith(".rels")) continue;
                    using (var input = part.Open())
                    using (var reader = XmlReader.Create(input, new XmlReaderSettings { DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null, MaxCharactersInDocument = 32000000 }))
                    {
                        var xml = XDocument.Load(reader);
                        foreach (var element in xml.Descendants())
                        {
                            if (string.Equals((string)element.Attribute("TargetMode"), "External", StringComparison.OrdinalIgnoreCase)
                                && !((string)element.Attribute("Type") ?? "").EndsWith("/hyperlink"))
                                throw new IOException("DOCX korzysta z zasobów zewnętrznych. Zapisz PDF w Wordzie.");
                            if (element.Name.LocalName == "altChunk" || ((string)element.Attribute("ContentType") ?? "").ToLowerInvariant().Contains("macroenabled"))
                                throw new IOException("Nieobsługiwana zawartość DOCX. Zapisz PDF w Wordzie.");
                        }
                        string fields = string.Concat(xml.Descendants().Where(x => x.Name.LocalName == "instrText").Select(x => x.Value))
                            + string.Join(" ", xml.Descendants().Attributes().Where(a => a.Name.LocalName == "instr").Select(a => a.Value));
                        if (Regex.IsMatch(fields, @"DDE|INCLUDETEXT|INCLUDEPICTURE|DATABASE|\bLINK\b|\bRD\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant))
                            throw new IOException("DOCX zawiera aktywne pola zewnętrzne. Zapisz PDF w Wordzie.");
                    }
                }
            }
        }

        internal static byte[] ConvertDocx(byte[] source)
        {
            Type type = Type.GetTypeFromProgID("Word.Application");
            if (type == null) throw new IOException("Konwersja DOCX wymaga programu Microsoft Word. Możesz też wybrać gotowy PDF.");
            string dir = Path.Combine(Path.GetTempPath(), "envi-docx-" + Guid.NewGuid().ToString("N"));
            string input = Path.Combine(dir, "dokument.docx"), output = Path.Combine(dir, "dokument.pdf");
            object word = null, documents = null, document = null;
            try
            {
                CheckPackage(source);
                Directory.CreateDirectory(dir);
                File.WriteAllBytes(input, source);
                word = Activator.CreateInstance(type);
                OutlookMailbox.Set(word, "AutomationSecurity", 3);
                OutlookMailbox.Set(word, "DisplayAlerts", 0);
                documents = OutlookMailbox.Get(word, "Documents");
                object m = Type.Missing;
                document = OutlookMailbox.Call(documents, "Open", input, false, true, false, "", m, m, m, m, m, m, false, false, m, true, m);
                OutlookMailbox.Call(document, "ExportAsFixedFormat", output, 17);
                var file = new FileInfo(output);
                if (!file.Exists || file.Length < 5 || file.Length > 32L * 1024 * 1024)
                    throw new IOException("Word nie utworzył PDF do 32 MiB.");
                return File.ReadAllBytes(output);
            }
            catch (IOException) { throw; }
            catch (Exception ex) { throw new IOException("Nie udało się utworzyć PDF. Sprawdź DOCX w Wordzie lub dodaj gotowy PDF.", ex); }
            finally
            {
                try { if (document != null) OutlookMailbox.Call(document, "Close", 0); } catch (Exception) { }
                OutlookMailbox.Release(document);
                OutlookMailbox.Release(documents);
                try { if (word != null) OutlookMailbox.Call(word, "Quit", 0); } catch (Exception) { }
                OutlookMailbox.Release(word);
                if (Directory.Exists(dir)) Directory.Delete(dir, true);
            }
        }
    }
}
