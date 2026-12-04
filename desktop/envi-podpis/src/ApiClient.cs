using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;

namespace EnviPodpis
{
    internal sealed class ApiException : Exception
    {
        public int Status;            // 0 = brak odpowiedzi HTTP
        public bool NoConnection;
        public bool TimedOut;
        public string ServerMessage;
        public bool SubmissionUnconfirmed;

        public bool IsUncertainResponse
        {
            get { return Status == 0 || Status == 408 || Status >= 500 || (Status >= 200 && Status < 300); }
        }

        public ApiException(string message) : base(message) { }
    }

    internal sealed class JobInfo
    {
        public string Status;
        public List<string> FileNames = new List<string>();
        public string MinProgramVersion;
        public string ExpiresAt;
    }

    internal sealed class PreparedFile
    {
        public int Index;
        public string Name;
        public int Pages;
        public string ServerCheckCode;
        public byte[] Hash;
        public string CheckCode;      // liczony lokalnie z hasha, ktory naprawde podpisujemy
    }

    internal sealed class SkippedFile
    {
        public int Index;
        public string Name;
        public string Reason;
    }

    internal sealed class CopyCandidate
    {
        public int Index;
        public string Name;
        public string Sha256;
        public string RestrictionDescription;
        public bool Accept;
    }

    internal sealed class SignatureSubmission
    {
        public string Status;
        public readonly List<string> Warnings = new List<string>();

        public static SignatureSubmission FromResponse(object response)
        {
            SignatureSubmission result = new SignatureSubmission { Status = Json.GetString(response, "status") };
            foreach (object warning in Json.GetList(response, "warnings"))
            {
                string message = warning as string;
                if (!String.IsNullOrWhiteSpace(message)) result.Warnings.Add(message);
            }
            return result;
        }
    }

    internal sealed class SigningProgress
    {
        public string Stage;
        public int Index;
        public int Total;
        public string Name;
    }

    internal sealed class PreparationResult
    {
        public readonly List<PreparedFile> Files = new List<PreparedFile>();
        public readonly List<SkippedFile> SkippedFiles = new List<SkippedFile>();

        public List<CopyCandidate> CopyCandidates;
        public bool CanSign { get { return Files.Count > 0; } }

        public bool CandidatesMatch(JobInfo job)
        {
            if (CopyCandidates == null || Files.Count != 0 || SkippedFiles.Count != 0) return false;
            HashSet<int> indices = new HashSet<int>();
            foreach (CopyCandidate file in CopyCandidates)
                if (!MatchIndex(job, file.Index, file.Name, indices) || file.Sha256 == null ||
                    !System.Text.RegularExpressions.Regex.IsMatch(file.Sha256, "^[a-f0-9]{64}\\z")) return false;
            return true;
        }

        public bool Matches(JobInfo job)
        {
            if (CopyCandidates != null || job.FileNames.Count == 0 ||
                Files.Count + SkippedFiles.Count != job.FileNames.Count) return false;
            if (SkippedFiles.Count == 0 && Files.TrueForAll(file => file.Index == -1)) return true;
            HashSet<int> indices = new HashSet<int>();
            int previousIndex = -1;
            foreach (PreparedFile file in Files)
            {
                if (file.Index <= previousIndex || !MatchIndex(job, file.Index, file.Name, indices)) return false;
                previousIndex = file.Index;
            }
            foreach (SkippedFile file in SkippedFiles)
                if (!MatchIndex(job, file.Index, file.Name, indices) || String.IsNullOrWhiteSpace(file.Reason)) return false;
            return true;
        }

        private static bool MatchIndex(JobInfo job, int index, string name, HashSet<int> indices)
        {
            return index >= 0 && index < job.FileNames.Count &&
                String.Equals(name, job.FileNames[index], StringComparison.Ordinal) && indices.Add(index);
        }
    }

    internal sealed class ApiClient
    {
        private readonly string baseUrl;

        public string BaseUrl { get { return baseUrl; } }

        public ApiClient(string baseUrl)
        {
            this.baseUrl = baseUrl.TrimEnd('/');
        }

        public static void ConfigureTls()
        {
            // TLS 1.2 jako minimum. Tls13 = 12288 (jest w .NET 4.8, ale nie na kazdym Windowsie).
            try
            {
                System.Net.ServicePointManager.SecurityProtocol =
                    (SecurityProtocolType)3072 | (SecurityProtocolType)12288;
            }
            catch (Exception)
            {
                System.Net.ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072;
            }
        }

        public static bool IsValidToken(string token)
        {
            if (token == null || token.Length < 20 || token.Length > 128) return false;
            foreach (char c in token)
            {
                bool ok = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-';
                if (!ok) return false;
            }
            return true;
        }

        // envi-podpis://job/TOKEN  ->  TOKEN albo null. Nic poza tokenem nie jest brane z linku.
        public static string ParseJobToken(string arg)
        {
            if (arg == null) return null;
            string prefix = Config.ProtocolName + ":";
            if (!arg.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) return null;
            string rest = arg.Substring(prefix.Length).TrimStart('/');
            string[] parts = rest.Split('/');
            if (parts.Length < 2 || !string.Equals(parts[0], "job", StringComparison.OrdinalIgnoreCase)) return null;
            for (int i = 2; i < parts.Length; i++)
            {
                if (parts[i].Length != 0) return null;
            }
            return IsValidToken(parts[1]) ? parts[1] : null;
        }

        public JobInfo GetJob(string token)
        {
            object r = Send("GET", "/signing/jobs/" + token, null, 20000);
            JobInfo job = new JobInfo();
            job.Status = Json.GetString(r, "status");
            job.MinProgramVersion = Json.GetString(r, "minProgramVersion");
            job.ExpiresAt = Json.GetString(r, "expiresAt");
            foreach (object f in Json.GetList(r, "files"))
            {
                job.FileNames.Add(Json.GetString(f, "name") ?? "(bez nazwy)");
            }
            return job;
        }

        public PreparationResult SubmitCertificate(string token, List<string> chainBase64,
            Action<SigningProgress> progress = null, List<CopyCandidate> copyDecisions = null)
        {
            Dictionary<string, object> body = new Dictionary<string, object>();
            body["chain"] = chainBase64;
            body["allowPartial"] = true;
            body["protectedPdf"] = true;
            if (copyDecisions != null)
            {
                List<object> approvals = new List<object>();
                foreach (CopyCandidate file in copyDecisions)
                    approvals.Add(new Dictionary<string, object> { { "index", file.Index }, { "sha256", file.Sha256 }, { "accept", file.Accept } });
                body["copyDecisions"] = approvals;
            }
            // Serwer przygotowuje tu PDF-y (eksport, grafika), wiec dajemy mu sporo czasu.
            object r = Send("POST", "/signing/jobs/" + token + "/certificate", body, 120000, progress);
            return ParsePreparation(r);
        }

        internal static PreparationResult ParsePreparation(object r)
        {
            string error = Json.GetString(r, "errorMessage");
            if (!String.IsNullOrEmpty(error))
                throw new ApiException(error) { Status = 422, ServerMessage = error };
            PreparationResult result = new PreparationResult();
            foreach (object f in Json.GetList(r, "files"))
            {
                PreparedFile p = new PreparedFile();
                p.Index = Json.GetInt(f, "index", -1);
                p.Name = Json.GetString(f, "name") ?? "(bez nazwy)";
                p.Pages = Json.GetInt(f, "pages", 0);
                p.ServerCheckCode = Json.GetString(f, "checkCode");
                p.Hash = ParseHash(Json.GetString(f, "hashToSign"));
                if (p.Hash == null)
                {
                    throw new ApiException("PS zwrocil nieczytelny skrot pliku.");
                }
                p.CheckCode = FormatCheckCode(p.Hash);
                result.Files.Add(p);
            }
            foreach (object f in Json.GetList(r, "skippedFiles"))
            {
                result.SkippedFiles.Add(new SkippedFile
                {
                    Index = Json.GetInt(f, "index", -1),
                    Name = Json.GetString(f, "name"),
                    Reason = Json.GetString(f, "reason"),
                });
            }
            IDictionary<string, object> response = Json.AsObject(r);
            if (response != null && response.ContainsKey("copyCandidates"))
            {
                if (!(response["copyCandidates"] is object[])) throw new ApiException("PS zwrócił nieczytelną listę kopii PDF.");
                result.CopyCandidates = new List<CopyCandidate>();
                foreach (object f in Json.GetList(r, "copyCandidates"))
                {
                    result.CopyCandidates.Add(new CopyCandidate
                    {
                        Index = Json.GetInt(f, "index", -1),
                        Name = Json.GetString(f, "name"),
                        Sha256 = Json.GetString(f, "sha256"),
                        RestrictionDescription = Json.GetString(f, "restrictionDescription"),
                    });
                }
            }
            return result;
        }

        public SignatureSubmission SubmitSignatures(string token, List<byte[]> signatures, Action<SigningProgress> progress = null)
        {
            List<object> items = new List<object>();
            for (int i = 0; i < signatures.Count; i++)
            {
                Dictionary<string, object> item = new Dictionary<string, object>();
                item["index"] = i;
                item["signature"] = Convert.ToBase64String(signatures[i]);
                items.Add(item);
            }
            Dictionary<string, object> body = new Dictionary<string, object>();
            body["signatures"] = items;
            string jobPath = "/signing/jobs/" + token;
            int submissionStatus = 0;
            try
            {
                object r = Send("POST", jobPath + "/signatures", body, 180000, progress);
                SignatureSubmission submission = SignatureSubmission.FromResponse(r);
                if (IsFinalSignatureStatus(submission.Status)) return submission;
            }
            catch (ApiException ex)
            {
                if (!ex.IsUncertainResponse && ex.Status != 409) throw;
                submissionStatus = ex.Status;
            }

            // Heroku może przerwać odpowiedź, gdy PS nadal zapisuje pliki. Sprawdzamy stan bez ponownego POST.
            const int waitMs = 120000;
            Stopwatch elapsed = Stopwatch.StartNew();
            while (elapsed.ElapsedMilliseconds < waitMs)
            {
                int remaining = waitMs - (int)elapsed.ElapsedMilliseconds;
                if (remaining <= 0) break;
                try
                {
                    object r = Send("GET", jobPath, null, Math.Min(8000, remaining));
                    SignatureSubmission submission = SignatureSubmission.FromResponse(r);
                    if (IsFinalSignatureStatus(submission.Status)) return submission;
                    if (submission.Status != "prepared" && submission.Status != "finalizing") break;
                }
                catch (ApiException ex)
                {
                    if (!ex.IsUncertainResponse && ex.Status != 429) break;
                }
                remaining = waitMs - (int)elapsed.ElapsedMilliseconds;
                if (remaining > 0) Thread.Sleep(Math.Min(2000, remaining));
            }

            throw new ApiException("PS nie potwierdził wyniku zapisu podpisów.")
            {
                Status = submissionStatus,
                SubmissionUnconfirmed = true
            };
        }

        private static bool IsFinalSignatureStatus(string status)
        {
            return status == "done" || status == "failed" || status == "cancelled" || status == "expired";
        }

        public void Cancel(string token, string reason)
        {
            Dictionary<string, object> body = new Dictionary<string, object>();
            body["reason"] = reason;
            Send("POST", "/signing/jobs/" + token + "/cancel", body, 8000);
        }

        // hashToSign: 64 znaki hex albo base64 z 32 bajtow.
        public static byte[] ParseHash(string s)
        {
            if (string.IsNullOrEmpty(s)) return null;
            s = s.Trim();
            if (s.Length == 64)
            {
                bool hex = true;
                foreach (char c in s)
                {
                    if (!Uri.IsHexDigit(c)) { hex = false; break; }
                }
                if (hex)
                {
                    byte[] b = new byte[32];
                    for (int i = 0; i < 32; i++) b[i] = Convert.ToByte(s.Substring(i * 2, 2), 16);
                    return b;
                }
            }
            try
            {
                byte[] b64 = Convert.FromBase64String(s);
                return b64.Length == 32 ? b64 : null;
            }
            catch (FormatException) { return null; }
        }

        public static string FormatCheckCode(byte[] hash)
        {
            string hex = hash[0].ToString("X2") + hash[1].ToString("X2") + hash[2].ToString("X2") + hash[3].ToString("X2");
            return hex.Substring(0, 4) + "-" + hex.Substring(4, 4);
        }

        public static string NormalizeCode(string code)
        {
            return code == null ? "" : code.Replace("-", "").Replace(" ", "").ToUpperInvariant();
        }

        private object Send(string method, string path, object body, int timeoutMs, Action<SigningProgress> progress = null)
        {
            string url = baseUrl + path;
            Uri uri = new Uri(url);
            if (uri.Scheme != Uri.UriSchemeHttps && !(uri.IsLoopback && Config.IsDebugBuild))
            {
                throw new ApiException("Niedozwolony adres.");
            }

            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(uri);
            req.Method = method;
            req.Timeout = timeoutMs;
            req.ReadWriteTimeout = timeoutMs;
            req.AllowAutoRedirect = false;
            req.UserAgent = "ENVI-Podpis/" + Config.FormatVersion(Config.CurrentVersion);
            req.Accept = progress == null ? "application/json" : "application/x-ndjson, application/json";

            if (body != null)
            {
                byte[] data = Encoding.UTF8.GetBytes(Json.Serialize(body));
                req.ContentType = "application/json; charset=utf-8";
                req.ContentLength = data.Length;
                try
                {
                    using (Stream s = req.GetRequestStream()) s.Write(data, 0, data.Length);
                }
                catch (WebException ex) { throw Translate(ex); }
            }

            HttpWebResponse resp = null;
            try
            {
                resp = (HttpWebResponse)req.GetResponse();
            }
            catch (WebException ex)
            {
                throw Translate(ex);
            }

            string text;
            int status;
            using (resp)
            {
                status = (int)resp.StatusCode;
                if (progress != null && (resp.ContentType ?? "").StartsWith("application/x-ndjson", StringComparison.OrdinalIgnoreCase))
                    return ReadProgress(resp, progress);
                text = ReadAll(resp);
            }
            if (status >= 300)
            {
                ApiException e = new ApiException("HTTP " + status);
                e.Status = status;
                e.ServerMessage = ServerMessageOf(text);
                throw e;
            }
            try { return Json.Parse(text); }
            catch (Exception)
            {
                ApiException e = new ApiException("Odpowiedz PS nie jest czytelna.");
                e.Status = status;
                throw e;
            }
        }

        private static object ReadProgress(HttpWebResponse response, Action<SigningProgress> progress)
        {
            try
            {
                using (Stream stream = response.GetResponseStream())
                using (StreamReader reader = new StreamReader(stream, Encoding.UTF8))
                {
                    string line;
                    while ((line = reader.ReadLine()) != null)
                    {
                        if (String.IsNullOrWhiteSpace(line)) continue;
                        object item = Json.Parse(line);
                        string type = Json.GetString(item, "type");
                        if (type == "result")
                        {
                            object value;
                            IDictionary<string, object> fields = Json.AsObject(item);
                            if (fields != null && fields.TryGetValue("value", out value)) return value;
                            break;
                        }
                        if (type != "progress") continue;
                        int index = Json.GetInt(item, "index", 0);
                        int total = Json.GetInt(item, "total", 0);
                        if (index > 0 && index <= total)
                            progress(new SigningProgress { Stage = Json.GetString(item, "stage"),
                                Index = index, Total = total, Name = Json.GetString(item, "name") });
                    }
                }
            }
            catch (IOException) { }
            catch (WebException) { }
            catch (ArgumentException) { }
            catch (InvalidOperationException) { }
            throw new ApiException("Odpowiedź PS zakończyła się przed potwierdzeniem wyniku.") { Status = 200 };
        }

        private static ApiException Translate(WebException ex)
        {
            HttpWebResponse r = ex.Response as HttpWebResponse;
            if (r != null)
            {
                string text;
                int status = (int)r.StatusCode;
                using (r) text = ReadAll(r);
                ApiException e = new ApiException("HTTP " + status);
                e.Status = status;
                e.ServerMessage = ServerMessageOf(text);
                return e;
            }
            ApiException n = new ApiException(ex.Message);
            if (ex.Status == WebExceptionStatus.Timeout) n.TimedOut = true; else n.NoConnection = true;
            return n;
        }

        private static string ReadAll(HttpWebResponse r)
        {
            try
            {
                using (Stream s = r.GetResponseStream())
                using (StreamReader sr = new StreamReader(s, Encoding.UTF8))
                {
                    return sr.ReadToEnd();
                }
            }
            catch (Exception) { return ""; }
        }

        private static string ServerMessageOf(string text)
        {
            try
            {
                object o = Json.Parse(text);
                string m = Json.GetString(o, "errorMessage");
                if (m == null) m = Json.GetString(o, "message");
                if (m != null && m.Length > 300) m = m.Substring(0, 300);
                return m;
            }
            catch (Exception) { return null; }
        }
    }
}
