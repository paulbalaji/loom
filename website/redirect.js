export default {
  fetch(request) {
    const url = new URL(request.url);
    if (url.protocol !== "http:" || url.hostname !== "loom.party") {
      return new Response(null, { status: 404 });
    }
    return Response.redirect(
      "https://loom.party" + url.pathname + url.search,
      308,
    );
  },
};
